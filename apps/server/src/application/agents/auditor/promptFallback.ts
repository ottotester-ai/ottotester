/**
 * Shared auditor prompt-fetch helper.
 *
 * Every per-stage auditor needs the same three-step setup before
 * calling its LLM judge:
 *
 *   1. Fetch the active system prompt via the stage's
 *      `buildXJudgeSystemPrompt()` async helper (which itself reads
 *      from `promptRepo.getActive(name)`).
 *   2. On error (Mongo down, broken active-pointer, etc.) log at
 *      `error` level and fall back to the code-bundled default body.
 *      A broken-pointer condition deliberately throws from the repo
 *      so an operator sees the inconsistency; if we let that escape
 *      the auditor batch function, EVERY audit would abort until the
 *      operator repaired Mongo — the inverse of the "best-effort,
 *      never-blocking" contract documented on `auditor/index.ts`.
 *   3. Stamp prompt name + version + versionId on the active OTel
 *      span so a Phoenix trace viewer can answer "which prompt
 *      version produced this output?" by reading the trace alone.
 *
 * Before extraction this lived inline in both
 * `auditor/stages/generator.ts` and `auditor/stages/planner.ts` as
 * byte-identical ~20-line blocks. Centralising means a future change
 * to the span attribute names, the fallback-logging shape, or the
 * stamping rules edits one place. Future stages (healer-stage,
 * analyzer-stage) should call this rather than copy the inline block.
 */
import { trace as otelTrace } from '@opentelemetry/api'
import { stampPromptOnSpan, type ComposedPrompt } from '@server/application/agents/prompts/promptComposer.js'
import { DEFAULT_UNTRUSTED_TEXT } from '@server/application/agents/prompts/untrustedText.js'

export interface AuditorPromptFetchResult {
  /** The composed prompt body — either fetched from the repo or the
   * code-bundled fallback. Always defined. */
  body: string
  /** Prompt chunk name. Same value whether fetched or fell back —
   * the stage's fallback uses the same name so trace stamping is
   * consistent across the two paths. */
  name: string
  /** Mongo version number. `0` on the fallback path (mirrors what
   * the repo would return for a never-seeded prompt). */
  version: number
  /** Mongo `_id` of the PromptVersion. `null` on the fallback path. */
  versionId: string | null
}

/**
 * Fetch a per-stage auditor's system prompt with the standard
 * fallback + span-stamp shape. Stamps `prompt.name` / `prompt.version`
 * / `prompt.version.id` on the currently active OTel span (which the
 * orchestrator opens as `agent:auditor` before calling the stage's
 * batch function).
 *
 * `tag` appears in the fallback log message (`[auditor:<tag>] prompt
 * fetch failed, falling back to code-bundled rubric: …`) — pass a
 * short stage identifier like `'planner'` or `'generator'` so log
 * scraping per stage stays trivial.
 */
export async function fetchAuditorPrompt(
  fetchActive: () => Promise<ComposedPrompt>,
  fallbackName: string,
  fallbackBody: string,
  tag: string,
  log?: (level: 'info' | 'warn' | 'error' | 'debug', msg: string, details?: string) => void,
): Promise<AuditorPromptFetchResult> {
  let result: AuditorPromptFetchResult = {
    // The stage's code-bundled rubric still carries the shared rule about
    // outside text, in its code default: the store that failed holds the
    // edited one too.
    body: fallbackBody + '\n\n' + DEFAULT_UNTRUSTED_TEXT,
    name: fallbackName,
    version: 0,
    versionId: null,
  }
  try {
    const composed = await fetchActive()
    result = {
      body: composed.body,
      name: composed.name,
      version: composed.version,
      versionId: composed.versionId,
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    log?.(
      'debug',
      `[auditor:${tag}] prompt fetch failed, falling back to code-bundled rubric: ${msg}`,
    )
    // result retains the fallback shape set above.
  }

  stampPromptOnSpan(otelTrace.getActiveSpan(), result)

  return result
}
