/**
 * Test-case embedding adapter (semantic dedup at plan time).
 *
 * Thin domain layer over `infrastructure/embed/`, mirroring
 * `domain/candidateTests/retrieval/embed.ts` and
 * `domain/hints/retrieval/embed.ts`. Owns the test-case-specific embed
 * input shape and the canonical text formatting; the actual embed call
 * + env resolvers come from the entity-agnostic infrastructure layer.
 *
 * The vector embeds a test's `name + description + steps`, so two tests
 * that mean the same thing ("User signs in successfully" vs
 * "Authenticated user reaches dashboard") land close in vector space
 * even when their names share no words — which is exactly what the
 * exact-name dedup misses.
 */
import {
  tryEmbedText,
  embedTextsMany,
  type EmbeddingResult,
  type EmbedTextOptions,
} from '@server/infrastructure/embed/index.js'
import type { IMcpStep } from '@server/db/models/TestPlan.js'

export {
  resolveEmbeddingModel,
  resolveEmbeddingDimensions,
  // See the sibling hints adapter: resolving a per-model number
  // against the configured model belongs on this side of the line.
  perModelValue,
} from '@server/infrastructure/embed/index.js'

/** Subset of a test case's fields that contribute to the embed input.
 * Loose (all optional) so both the planner's `ShreddedTestCase` and a
 * persisted `TestCaseRow` can pass their natural fields without a
 * translation step. */
export interface TestCaseEmbedInput {
  name?: string
  description?: string
  /** Structured steps; flattened to surface text internally. Callers
   * pass the raw `mcpSteps` array — the embedding only needs the
   * surface text, not the structure. */
  mcpSteps?: IMcpStep[]
}

/** Result of a successful embed — alias of the entity-agnostic shape so
 * the vector/model/dims contract stays single-sourced. */
export type TestCaseEmbeddingResult = EmbeddingResult

/** Flatten `mcpSteps` into a compact, stable surface string. Each step
 * contributes its `perform` text plus a terse rendering of its
 * assertions (kind + target + the literal it checks). Order preserved;
 * empty pieces omitted. Built for retrieval, not display. */
function flattenMcpSteps(steps: IMcpStep[] | undefined): string {
  if (!steps || steps.length === 0) return ''
  return steps
    .map(s => {
      const perform = (s.perform ?? '').trim()
      const expects = (Array.isArray(s.expect) ? s.expect : [])
        .map(e => {
          // `expect` entries are a discriminated union (TypedAssertion) —
          // `target` / `text` / `pattern` / `value` exist only on some
          // members. Read them loosely: there's no single `description`
          // field, so render whatever literals are present so paraphrased-
          // but-equivalent assertions still embed close together.
          const a = e as Record<string, unknown>
          const parts = ['kind', 'target', 'text', 'pattern', 'value', 'measure', 'name', 'op', 'against']
            .map(k => a[k])
            .filter((v): v is string | number => typeof v === 'string' || typeof v === 'number')
            .map(v => String(v).trim())
            .filter(s => s.length > 0)
          return parts.join(' ')
        })
        .filter(p => p.length > 0)
        .join('; ')
      return [perform, expects].filter(p => p.length > 0).join(' → ')
    })
    .filter(line => line.length > 0)
    .join('\n')
}

/** Build the natural-language string embedded for a test case. Same
 * layout as the candidate adapter (name heading, description intent,
 * steps as enumerated behavior) so the two corpora share a conceptual
 * space. Empty fields are silently omitted. */
export function buildTestCaseEmbedText(input: TestCaseEmbedInput): string {
  const lines: string[] = []
  const name = input.name?.trim()
  if (name) lines.push(name)
  const description = input.description?.trim()
  if (description) lines.push(description)
  const stepsText = flattenMcpSteps(input.mcpSteps)
  if (stepsText) lines.push(`Steps:\n${stepsText}`)
  return lines.join('\n')
}

/** Best-effort embed. Returns null on failure (logs via the optional
 * logger). The create path sets `pendingEmbed: true` when this returns
 * null so the boot backfill retries; the dedup path falls through to
 * exact-name-only when it can't embed (over-insert beats failing the
 * plan). */
export async function tryEmbedTestCase(
  input: TestCaseEmbedInput,
  log?: (level: 'info' | 'warn' | 'error', message: string) => void,
  /** Forwarded to `tryEmbedText`, so a caller's usage sink meters it. */
  opts: EmbedTextOptions = {},
): Promise<TestCaseEmbeddingResult | null> {
  const text = buildTestCaseEmbedText(input)
  if (!text.trim()) return null
  return tryEmbedText(text, log, opts)
}

/** Batch embed for the boot backfill. Chunked under the hood; partial
 * failures don't lose the whole batch (each slot is independently null
 * on failure). */
export async function embedTestCasesMany(
  inputs: TestCaseEmbedInput[],
  opts: { chunkSize?: number; log?: (level: 'info' | 'warn' | 'error', message: string) => void } = {},
): Promise<Array<TestCaseEmbeddingResult | null>> {
  return embedTextsMany(inputs.map(buildTestCaseEmbedText), opts)
}
