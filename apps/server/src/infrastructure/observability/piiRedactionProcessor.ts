/**
 * OTel SpanProcessor that scrubs registered bearer tokens from span
 * attributes + events before export.
 *
 * Replaces the Langfuse SDK's `mask` option: Phoenix's OpenInference
 * span processor has no equivalent hook, so redaction has to happen
 * at the OTel layer — where every backend (Phoenix today, anything
 * else later) sees the same scrubbed shape.
 *
 * Registered as a peer to `OpenInferenceBatchSpanProcessor` in the
 * OTel pipeline, FIRST in registration order. `NodeSDK` wraps multiple
 * span processors in a `MultiSpanProcessor` whose `onEnd` iterates the
 * registered processors in order — so our redaction runs before
 * OpenInference's `onEnd` queues the span for export. Verified by
 * `__tests__/piiRedactionProcessor.test.ts`
 * which asserts a registered bearer is actually scrubbed from the
 * exported attribute payload.
 *
 * The class holds no state — it delegates to `maskRecursive` in
 * `redaction.ts`, which reads the process-wide `ACTIVE_BEARERS`
 * registry the orchestrator populates at run start.
 *
 * Mutability strategy: mutate `span.attributes` + each
 * `event.attributes` IN PLACE (overwrite keys on the existing
 * object) rather than reassigning the field to a fresh object. The
 * runtime `Span` implementation in `@opentelemetry/sdk-trace`
 * exposes these fields as mutable, but reassigning the reference
 * carries two risks downstream processors care about:
 *   1. Other processors may have cached the original `attributes`
 *      reference at `onStart` time; reassignment leaves their cache
 *      stale, in-place mutation flows through.
 *   2. Future SDK refactors that proxy the attribute field (e.g.
 *      lazy serialization wrappers) would treat reassignment as a
 *      no-op against the proxy.
 */
import type { Context, AttributeValue } from '@opentelemetry/api'
import type { SpanProcessor, ReadableSpan } from '@opentelemetry/sdk-trace'
import { maskRecursive } from './redaction.js'

export class PiiRedactionSpanProcessor implements SpanProcessor {
  onStart(_span: ReadableSpan, _ctx: Context): void {
    // No-op. Producers typically set attributes after span start; we
    // redact at onEnd so we catch everything they wrote.
  }

  onEnd(span: ReadableSpan): void {
    // See file header for the mutability rationale.
    const writable = span as unknown as {
      attributes: Record<string, AttributeValue | undefined>
      events?: Array<{ attributes?: Record<string, AttributeValue | undefined> }>
    }
    redactAttributesInPlace(writable.attributes)
    if (Array.isArray(writable.events)) {
      for (const event of writable.events) {
        if (event.attributes) redactAttributesInPlace(event.attributes)
      }
    }
  }

  forceFlush(): Promise<void> {
    return Promise.resolve()
  }

  shutdown(): Promise<void> {
    return Promise.resolve()
  }
}

/** Walk an attribute map and apply bearer redaction in place. OTel
 * attribute values are primitive or primitive-array; strings get
 * masked, string-arrays get element-wise masked, everything else
 * passes through unchanged. Mutating in place keeps any cached
 * reference to this map (held by downstream span processors or by
 * future SDK refactors) coherent — vs. reassigning the field to a
 * fresh object, which would leave caches stale. */
function redactAttributesInPlace(
  attrs: Record<string, AttributeValue | undefined>,
): void {
  for (const k of Object.keys(attrs)) {
    attrs[k] = redactAttributeValue(attrs[k])
  }
}

function redactAttributeValue(v: AttributeValue | undefined): AttributeValue | undefined {
  if (v === undefined) return undefined
  if (typeof v === 'string') return maskRecursive(v) as string
  if (Array.isArray(v) && v.length > 0 && typeof v[0] === 'string') {
    // Homogeneous string array — element-wise mask.
    return (v as readonly (string | null | undefined)[]).map((s) =>
      typeof s === 'string' ? (maskRecursive(s) as string) : s,
    ) as AttributeValue
  }
  // Numbers, booleans, numeric arrays, boolean arrays pass through —
  // bearer-token shape is always a string.
  return v
}
