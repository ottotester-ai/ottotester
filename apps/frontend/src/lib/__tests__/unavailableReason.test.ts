/**
 * The words the model catalog uses for a model this install can't use: the
 * short label on the row and the full sentence on hover. One case per reason
 * the server sends, because each is worded on its own and a reason that falls
 * through to the wrong branch still reads as plausible English.
 */
import { describe, expect, it } from 'vitest'
import type { ModelSupplierStatus } from '@/lib/api'
import { supplierNameFor, supplierOfSpec, unavailableReasonHint, unavailableReasonLabel } from '../agentModelSpec'

const suppliers: ModelSupplierStatus[] = [
  { supplier: 'anthropic', name: 'Anthropic', state: 'noKey', listedCount: 0, keySetting: 'MODEL_API_KEY_ANTHROPIC' },
  { supplier: 'google', name: 'Google', state: 'noKey', listedCount: 0, keySetting: 'MODEL_API_KEY_GOOGLE' },
  { supplier: 'ottocloud', name: 'OttoCloud', state: 'noKey', listedCount: 0, keySetting: 'MODEL_API_KEY_OTTOCLOUD' },
]

describe('supplierOfSpec', () => {
  it('reads the prefix', () => {
    expect(supplierOfSpec('anthropic:claude-opus-5')).toBe('anthropic')
  })

  it('gives a name with no prefix to the supplier the server uses for it', () => {
    expect(supplierOfSpec('gpt-5.4')).toBe('openai')
  })
})

describe('supplierNameFor', () => {
  it('uses the name the server sent', () => {
    expect(supplierNameFor('ottocloud', suppliers)).toBe('OttoCloud')
  })

  it('capitalizes a maker the server lists no supplier for', () => {
    expect(supplierNameFor('mistral', suppliers)).toBe('Mistral')
  })

  it('falls back when there is no supplier at all', () => {
    expect(supplierNameFor(undefined, suppliers)).toBe('Its supplier')
  })
})

describe('the label on the row', () => {
  it('names the missing key, with "an" or "a" by the name', () => {
    expect(unavailableReasonLabel('noKey', 'anthropic', 'Anthropic')).toBe('Needs an Anthropic key')
    expect(unavailableReasonLabel('noKey', 'google', 'Google')).toBe('Needs a Google key')
  })

  it('asks for a connection, not a key, for the hosted supplier', () => {
    expect(unavailableReasonLabel('noKey', 'ottocloud', 'OttoCloud')).toBe('Connect to OttoCloud')
  })

  it('words every other reason', () => {
    expect(unavailableReasonLabel('keyRejected', 'openrouter', 'OpenRouter')).toBe('OpenRouter turned down the key')
    expect(unavailableReasonLabel('notListed', 'ottocloud', 'OttoCloud')).toBe('No longer offered by OttoCloud')
    expect(unavailableReasonLabel('noPrice', 'ottocloud', 'OttoCloud')).toBe('No price yet')
    expect(unavailableReasonLabel('unsupported', 'mistral', 'Mistral')).toBe("Can't be used with OttoTester")
  })
})

describe('the sentence on hover', () => {
  it('says where a missing key goes', () => {
    expect(unavailableReasonHint('noKey', 'anthropic', 'Anthropic', 'MODEL_API_KEY_ANTHROPIC'))
      .toBe('Put an Anthropic key in MODEL_API_KEY_ANTHROPIC in your .env file, then restart.')
  })

  it('names no key setting for the hosted supplier', () => {
    const hint = unavailableReasonHint('noKey', 'ottocloud', 'OttoCloud', 'MODEL_API_KEY_OTTOCLOUD')
    expect(hint).toBe("This install isn't connected to OttoCloud.")
    expect(hint).not.toMatch(/MODEL_API_KEY/)
  })

  it('says where a working key goes when one was turned down', () => {
    expect(unavailableReasonHint('keyRejected', 'openrouter', 'OpenRouter', 'MODEL_API_KEY_OPENROUTER'))
      .toBe("OpenRouter turned down this install's key. Put a working key in MODEL_API_KEY_OPENROUTER, then restart.")
  })

  it('uses the Assignments sentence for the rest', () => {
    expect(unavailableReasonHint('notListed', 'ottocloud', 'OttoCloud', undefined))
      .toBe('OttoCloud no longer lists this model for this install.')
    expect(unavailableReasonHint('noPrice', 'ottocloud', 'OttoCloud', undefined))
      .toBe("OttoTester has no price for this model, so it isn't offered.")
    expect(unavailableReasonHint('unsupported', 'mistral', 'Mistral', undefined))
      .toBe("OttoTester can't call Mistral models directly.")
  })
})
