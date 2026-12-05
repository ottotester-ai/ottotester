/**
 * A fingerprint of a test's steps: what each step does and checks, and
 * nothing else. OttoTester's review of a test's plan saves it, and the
 * Tests page compares it with the test's saved steps, so a review stops
 * describing a test once its steps change.
 *
 * The same steps must always give the same fingerprint, whether they are
 * the planner's in-memory rows or a document read back from Mongo. So it
 * keeps only each step's action and checks, sorts every object's keys, and
 * drops ids, the generator's notes (`generationContext`) and the mark that
 * a check came from the run's request (`requested`), which are bookkeeping
 * and can differ between the two.
 *
 * Here, in the test-case module, because that module owns `mcpSteps`.
 */
import { fingerprintScriptSource } from '@server/domain/testScripts/scriptFingerprint.js'

/** Fields that are bookkeeping, not what a step does or checks. */
const DROPPED = new Set(['_id', 'id', 'generationContext', 'requested'])

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    const plain = typeof (value as { toObject?: () => unknown }).toObject === 'function'
      ? (value as { toObject: () => unknown }).toObject()
      : value
    return Object.fromEntries(
      Object.entries(plain as Record<string, unknown>)
        .filter(([k, v]) => !DROPPED.has(k) && v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, canonical(v)]),
    )
  }
  return value
}

export function fingerprintTestSteps(steps: ReadonlyArray<{ perform?: string; expect?: readonly unknown[] }>): string {
  const kept = steps.map(step => {
    const s = (typeof (step as { toObject?: () => unknown }).toObject === 'function'
      ? (step as unknown as { toObject: () => unknown }).toObject()
      : step) as { perform?: string; expect?: readonly unknown[] }
    return { perform: s.perform ?? '', expect: canonical(s.expect ?? []) }
  })
  return fingerprintScriptSource(JSON.stringify(kept))
}
