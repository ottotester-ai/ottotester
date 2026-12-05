/**
 * PII redaction SpanProcessor tests.
 *
 * Addresses a test-coverage gap flagged in code review:
 * the SpanProcessor mutability strategy claims to flow scrubbed
 * attributes through to downstream processors, but had no direct
 * unit test asserting that a registered bearer is actually scrubbed
 * from an exported attribute payload.
 *
 * Tests construct minimal `ReadableSpan`-shaped objects (the
 * processor only reads `attributes` + `events`; nothing else) and
 * verify in-place mutation. Doesn't initialize a real OTel SDK —
 * the SpanProcessor's contract is "given a span with these fields,
 * mutate them"; we test that contract directly.
 */
import { describe, it, expect } from 'vitest'
import { PiiRedactionSpanProcessor } from '../piiRedactionProcessor.js'
import { registerActiveBearers } from '../redaction.js'

type FakeSpan = {
  attributes: Record<string, unknown>
  events?: Array<{ attributes?: Record<string, unknown> }>
}

describe('PiiRedactionSpanProcessor', () => {
  it('scrubs registered bearer from string attributes on onEnd', () => {
    const dispose = registerActiveBearers(['secret-xyz-123'])
    try {
      const processor = new PiiRedactionSpanProcessor()
      const span: FakeSpan = {
        attributes: {
          'prompt.text': 'login with secret-xyz-123 then continue',
          'other.attr': 'no secret here',
        },
      }
      // SpanProcessor.onEnd takes a ReadableSpan; our FakeSpan satisfies
      // the runtime contract (the processor only reads `attributes` +
      // `events` fields). Cast through unknown for the type-level
      // assertion.
      processor.onEnd(span as unknown as Parameters<typeof processor.onEnd>[0])
      expect(span.attributes['prompt.text']).toBe('login with [REDACTED] then continue')
      expect(span.attributes['other.attr']).toBe('no secret here')
    } finally {
      dispose()
    }
  })

  it('scrubs registered bearer from event attributes', () => {
    const dispose = registerActiveBearers(['mybearer-abc'])
    try {
      const processor = new PiiRedactionSpanProcessor()
      const span: FakeSpan = {
        attributes: {},
        events: [
          { attributes: { 'evt.msg': 'leaked mybearer-abc here' } },
          { attributes: { 'evt.other': 42 } },
          { /* no attributes — should not crash */ },
        ],
      }
      processor.onEnd(span as unknown as Parameters<typeof processor.onEnd>[0])
      expect(span.events![0].attributes!['evt.msg']).toBe('leaked [REDACTED] here')
      // Non-string attribute values pass through unchanged.
      expect(span.events![1].attributes!['evt.other']).toBe(42)
    } finally {
      dispose()
    }
  })

  it('mutates the attributes object IN PLACE (does not reassign the field)', () => {
    // Downstream span processors may have cached the original
    // `attributes` reference at onStart; in-place mutation flows
    // through, reassignment would leave their cache stale. This test
    // pins the in-place contract.
    const dispose = registerActiveBearers(['secret-ref-1'])
    try {
      const processor = new PiiRedactionSpanProcessor()
      const attrs: Record<string, unknown> = { k: 'has secret-ref-1' }
      const span: FakeSpan = { attributes: attrs }
      processor.onEnd(span as unknown as Parameters<typeof processor.onEnd>[0])
      // Same object reference — not reassigned.
      expect(span.attributes).toBe(attrs)
      // Mutated in place — the scrubbed value is visible through the
      // original reference, not just `span.attributes`.
      expect(attrs.k).toBe('has [REDACTED]')
    } finally {
      dispose()
    }
  })

  it('applies element-wise mask to homogeneous string arrays', () => {
    const dispose = registerActiveBearers(['leak-xyz'])
    try {
      const processor = new PiiRedactionSpanProcessor()
      const span: FakeSpan = {
        attributes: {
          strings: ['safe', 'has leak-xyz here', 'also safe'],
          numbers: [1, 2, 3],
          bools: [true, false],
        },
      }
      processor.onEnd(span as unknown as Parameters<typeof processor.onEnd>[0])
      expect(span.attributes.strings).toEqual(['safe', 'has [REDACTED] here', 'also safe'])
      // Non-string arrays pass through unchanged.
      expect(span.attributes.numbers).toEqual([1, 2, 3])
      expect(span.attributes.bools).toEqual([true, false])
    } finally {
      dispose()
    }
  })

  it('is a no-op when no bearers are registered (the common case)', () => {
    const processor = new PiiRedactionSpanProcessor()
    const span: FakeSpan = {
      attributes: { k: 'some text with no secrets' },
    }
    processor.onEnd(span as unknown as Parameters<typeof processor.onEnd>[0])
    expect(span.attributes.k).toBe('some text with no secrets')
  })

  it('handles spans with no events array (undefined or empty)', () => {
    const dispose = registerActiveBearers(['my-bearer-q'])
    try {
      const processor = new PiiRedactionSpanProcessor()
      // events undefined:
      const spanNoEvents: FakeSpan = { attributes: { k: 'has my-bearer-q' } }
      expect(() =>
        processor.onEnd(spanNoEvents as unknown as Parameters<typeof processor.onEnd>[0]),
      ).not.toThrow()
      expect(spanNoEvents.attributes.k).toBe('has [REDACTED]')
      // events empty:
      const spanEmptyEvents: FakeSpan = { attributes: { k: 'has my-bearer-q' }, events: [] }
      expect(() =>
        processor.onEnd(spanEmptyEvents as unknown as Parameters<typeof processor.onEnd>[0]),
      ).not.toThrow()
      expect(spanEmptyEvents.attributes.k).toBe('has [REDACTED]')
    } finally {
      dispose()
    }
  })

  it('forceFlush + shutdown are no-ops that resolve cleanly', async () => {
    const processor = new PiiRedactionSpanProcessor()
    await expect(processor.forceFlush()).resolves.toBeUndefined()
    await expect(processor.shutdown()).resolves.toBeUndefined()
  })

  it('skips bearers shorter than 4 characters (high false-positive risk)', () => {
    // redaction.ts's registerActiveBearers documented contract: any
    // string < 4 chars is dropped before registration. Reaffirm here
    // by registering a short string and verifying nothing is scrubbed.
    const dispose = registerActiveBearers(['abc']) // 3 chars — should be ignored
    try {
      const processor = new PiiRedactionSpanProcessor()
      const span: FakeSpan = { attributes: { k: 'abc def ghi' } }
      processor.onEnd(span as unknown as Parameters<typeof processor.onEnd>[0])
      expect(span.attributes.k).toBe('abc def ghi')
    } finally {
      dispose()
    }
  })
})
