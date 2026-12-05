/**
 * verifyModel — issue the smallest valid call against the provider
 * for one verification target, classify the result, persist.
 *
 * **One function, two callers:** the scheduled sweep iterates every
 * target and calls `verifyModel(t)` per row; the per-row "Check now"
 * route also calls `verifyModel(t)`. Same code path, same fix-message
 * map, same persistence. The two callers cannot drift. Checking a model
 * before it is saved (`checkCandidateModel`) runs the same agent
 * probe, `probeAgentModel`, and records nothing.
 *
 * **Call shapes** (kept as small as the provider tolerates):
 *   - Agent LLM — a "hi" completion capped at `maxOutputTokens: 16`.
 *     Small enough to be cheap, large enough that a 1-token request
 *     isn't rejected outright and a normal model can return a clean
 *     stop. Captures latency.
 *   - Embedding — a one-string embed of "hi". Captures the returned
 *     vector length so a dim-mismatch can be detected against the
 *     `expectedDimensions` field on the target.
 *
 * **Errors are caught and classified.** A throw here would orphan the
 * status row in a half-written state (and the scheduled sweep would
 * stop at the first failing target). Catching + classifying is the
 * load-bearing invariant — every check completes and writes a row.
 *
 * **Output-limit truncation is a PASS.** A reasoning model (gpt-5.x,
 * o-series) spends the tiny output budget on internal reasoning and
 * throws "max_tokens / could not finish the message" before emitting a
 * visible token. That proves the key + model + endpoint work, so the
 * probe treats `isOutputLimitReached` as working rather than a false
 * "Provider returned: …" failure.
 *
 * The check uses the existing `resolveModel` + `embeddingModelFor`
 * primitives directly so the verifier's call shape matches what the
 * agents actually issue at runtime — there's no separate "dry-run"
 * surface that could pass while real calls fail (or vice versa).
 */
import { generateText } from 'ai'
import { embed } from 'ai'
import { resolveModel } from '@server/infrastructure/llm/index.js'
import { embeddingModelFor } from '@server/infrastructure/embed/index.js'
import { classifyError, isOutputLimitReached, type ClassifiedError } from './errorClassifier.js'
import { errorToFixMessage } from './errorToFixMessage.js'
import { upsertStatus } from './repository.js'
import type { AgentTarget, VerificationTarget } from './targets.js'
import type { IModelVerificationStatus } from '@server/db/models/ModelVerificationStatus.js'

export interface VerifyModelResult {
  ok: boolean
  latencyMs: number
  /** When `ok === false`, the error class chosen by the classifier. */
  errorClass?: import('./errorClassifier.js').ClassifiedError['errorClass']
  /** Raw provider error. Captured so the diagnostic surface can show
   * it under the plain-language fix message. */
  errorMessage?: string
  /** The plain-language string the UI renders. */
  fixMessage?: string
  /** Embedding-only: the vector length returned by the embed call. */
  observedDimensions?: number
}

/** Wall-clock cap on a single reachability probe, in ms.
 *
 * Not operator-tunable: this is not a quality knob, it is the definition
 * of "answers promptly enough to count as reachable". A provider slower
 * than this fails the probe, which is the correct answer rather than a
 * misconfiguration. */
const PROBE_TIMEOUT_MS = 30_000

/** Run the smallest valid call against the provider for the given
 * target, classify, persist, return the result. Both the scheduled
 * sweep and the per-row Check now route call this. */
export async function verifyModel(
  target: VerificationTarget,
): Promise<VerifyModelResult> {
  const startedAt = Date.now()
  const lastCheckedAt = new Date()

  try {
    if (target.kind === 'agent') {
      const probe = await probeAgentModel(target)
      if (probe.ok) {
        await upsertStatus({
          targetId: target.targetId,
          targetKind: 'agent',
          displayName: target.displayName,
          provider: target.provider,
          modelId: target.model,
          state: 'working',
          latencyMs: probe.latencyMs,
          lastCheckedAt,
          lastSuccessAt: lastCheckedAt,
        })
        return { ok: true, latencyMs: probe.latencyMs }
      }
      const fixMessage = errorToFixMessage({ target, classification: probe.classification })
      await upsertStatus({
        targetId: target.targetId,
        targetKind: 'agent',
        displayName: target.displayName,
        provider: target.provider,
        modelId: target.model,
        state: 'notWorking',
        errorClass: probe.classification.errorClass,
        errorMessage: probe.classification.rawMessage,
        fixMessage,
        latencyMs: probe.latencyMs,
        lastCheckedAt,
      })
      return {
        ok: false,
        latencyMs: probe.latencyMs,
        errorClass: probe.classification.errorClass,
        errorMessage: probe.classification.rawMessage,
        fixMessage,
      }
    }

    // Embedding target. Use the model spec already resolved into the
    // target (target.model) for the embed call rather than re-resolving
    // `resolveEmbeddingModel()` here — re-resolving could read a
    // different value if EMBEDDING_MODEL changed between target
    // enumeration and this call (common in tests, possible in a
    // long-running process), making the checked model and the persisted
    // `modelId` disagree.
    const result = await embed({
      model: embeddingModelFor(target.model),
      value: 'hi',
    })
    const observed = result.embedding.length
    const latencyMs = Date.now() - startedAt

    if (observed !== target.expectedDimensions) {
      // Successful HTTP response, mismatched dims. Classify externally
      // (the classifier is text-based and never sees the dim count) and
      // persist as "Not working" with the dim-mismatch fix message.
      const fixMessage = errorToFixMessage({
        target,
        classification: {
          errorClass: 'dimMismatch',
          rawMessage: `Returned ${observed} dimensions; expected ${target.expectedDimensions}.`,
        },
        observedDimensions: observed,
      })
      await upsertStatus({
        targetId: target.targetId,
        targetKind: 'embedding',
        displayName: target.displayName,
        provider: target.provider,
        modelId: target.model,
        observedDimensions: observed,
        expectedDimensions: target.expectedDimensions,
        state: 'notWorking',
        errorClass: 'dimMismatch',
        errorMessage: `Returned ${observed} dimensions; expected ${target.expectedDimensions}.`,
        fixMessage,
        latencyMs,
        lastCheckedAt,
      })
      return {
        ok: false,
        latencyMs,
        errorClass: 'dimMismatch',
        errorMessage: `Returned ${observed} dimensions; expected ${target.expectedDimensions}.`,
        fixMessage,
        observedDimensions: observed,
      }
    }

    await upsertStatus({
      targetId: target.targetId,
      targetKind: 'embedding',
      displayName: target.displayName,
      provider: target.provider,
      modelId: target.model,
      observedDimensions: observed,
      expectedDimensions: target.expectedDimensions,
      state: 'working',
      latencyMs,
      lastCheckedAt,
      lastSuccessAt: lastCheckedAt,
    })
    return { ok: true, latencyMs, observedDimensions: observed }
  } catch (err) {
    // Reached by the embed call, or by a failure to record an agent's
    // result. An agent's own probe errors never get here: `probeAgentModel`
    // classifies them, output-limit-as-working included.
    const latencyMs = Date.now() - startedAt
    const classification = classifyError(err)
    const fixMessage = errorToFixMessage({
      target,
      classification,
    })
    await upsertStatus({
      targetId: target.targetId,
      targetKind: target.kind,
      displayName: target.displayName,
      provider: target.provider,
      modelId: target.model,
      expectedDimensions:
        target.kind === 'embedding' ? target.expectedDimensions : undefined,
      state: 'notWorking',
      errorClass: classification.errorClass,
      errorMessage: classification.rawMessage,
      fixMessage,
      latencyMs,
      lastCheckedAt,
    })
    return {
      ok: false,
      latencyMs,
      errorClass: classification.errorClass,
      errorMessage: classification.rawMessage,
      fixMessage,
    }
  }
}

/** One agent probe's result, before anything is recorded. */
export type AgentProbeResult =
  | { ok: true; latencyMs: number }
  | {
      ok: false
      latencyMs: number
      /** The probe's own time limit ran out. Kept apart from the
       * classification, which files a timeout under `unknown`. */
      timedOut: boolean
      classification: ClassifiedError
    }

/**
 * The agent probe: a "hi" completion capped at 16 output tokens, against
 * the target's model, within `PROBE_TIMEOUT_MS`. Records nothing, so both
 * `verifyModel` (which records) and `checkCandidateModel` (which checks a
 * model not saved yet) run exactly the same call. Never throws.
 */
export async function probeAgentModel(target: AgentTarget): Promise<AgentProbeResult> {
  const startedAt = Date.now()
  // This path bypasses `callLlm` on purpose (see below), so it does
  // not inherit the gate's budget and needs its own. A probe that hangs
  // would stall the verification sweep behind it; the point of a
  // reachability check is to answer quickly or not at all.
  //
  // Much tighter than the gate's budget because the question is only
  // "does this provider answer at all". A provider that needs longer than
  // this to emit 16 tokens is not reachable in any useful sense.
  const probeAbort = AbortSignal.timeout(PROBE_TIMEOUT_MS)
  try {
    // The wrapper's `resolveModel(spec)` returns the AI-SDK `LanguageModel`
    // for the spec; calling `generateText` directly (rather than `callLlm`)
    // keeps this path off the telemetry-attached agent code path so a
    // verifier call doesn't pollute the Phoenix dashboards as if it were a
    // real agent run.
    //
    // It is therefore UNMETERED, knowingly. It spends a prompt and
    // at most 16 output tokens per configured model per sweep, and metering
    // it would mean either the dashboard pollution above or a second sink
    // for one caller. Recorded here so a future reader does not have to
    // rediscover that this is a decision rather than a gap. Says outright
    // that this is the install's own work. A scheduled sweep and a
    // superadmin button, not anything a customer asked for, so it bills the
    // install rather than naming a tenant: charging a customer for us
    // checking our own gateway would be a line they could not explain.
    //
    // Declared rather than left blank. On a deployment that signs, a call
    // with neither an organization nor this is refused, so a path nobody
    // remembered to wire fails loudly instead of quietly billing us.
    const lm = resolveModel(target.modelSpec, { billsInstall: true })
    await generateText({
      model: lm,
      prompt: 'hi',
      abortSignal: probeAbort,
      // Small cap — the probe only needs to prove reachability, not get a
      // useful answer. NOT 1: some providers reject a 1-token request
      // outright, and a reasoning model can't emit anything in 1 token. 16
      // lets a normal model return a clean stop; a reasoning model that
      // still truncates throws an output-limit error, read below as working.
      maxOutputTokens: 16,
    })
    return { ok: true, latencyMs: Date.now() - startedAt }
  } catch (err) {
    const latencyMs = Date.now() - startedAt
    // Output-token truncation is a PASS, not a failure. A "max_tokens /
    // output limit / could not finish the message" error means the request
    // authenticated, routed to the model, and the model ran — it only
    // exhausted the tiny probe budget. That is exactly what this check
    // verifies. (Reasoning models like gpt-5.x hit this every time; treating
    // it as a failure surfaced a false "Provider returned: …max_tokens…" on
    // otherwise-healthy models.) Agents only: the embed call
    // has no output-token budget, so it never comes through here.
    if (isOutputLimitReached(err)) return { ok: true, latencyMs }
    return { ok: false, latencyMs, timedOut: probeAbort.aborted, classification: classifyError(err) }
  }
}

/** What checking a model before saving it found. */
export type CandidateCheck =
  | { outcome: 'works' }
  /** The supplier could not be reached, so the model was not checked.
   * The caller saves anyway and says so. */
  | { outcome: 'unreachable'; errorMessage: string }
  /** The model failed its check; the caller saves nothing. */
  | {
      outcome: 'fails'
      errorClass: ClassifiedError['errorClass']
      errorMessage: string
      fixMessage: string
    }

/**
 * Check a model for an agent before it is saved, with the same probe the
 * saved models get, and record nothing: the model is not this agent's yet.
 *
 * **Only two failures count as "could not be reached"**: the checker's
 * `network` class (lookup, refused or reset connection, failed fetch) and
 * the probe's own time limit. Everything else, a supplier error, quota, a
 * rejected key, an unknown model or an unclassified error, is a failure, so
 * a model the supplier turned down is never saved because the answer was
 * unfamiliar. Applying a recommended model relies on the same rule.
 */
export async function checkCandidateModel(target: AgentTarget): Promise<CandidateCheck> {
  const probe = await probeAgentModel(target)
  if (probe.ok) return { outcome: 'works' }
  if (probe.timedOut || probe.classification.errorClass === 'network') {
    return { outcome: 'unreachable', errorMessage: probe.classification.rawMessage }
  }
  return {
    outcome: 'fails',
    errorClass: probe.classification.errorClass,
    errorMessage: probe.classification.rawMessage,
    // Shown on the Assignments page, where the model was just picked.
    fixMessage: errorToFixMessage({ target, classification: probe.classification, onAssignmentsPage: true }),
  }
}

/** Return the existing persisted status for a target, or `null` when
 * none has been recorded yet. Convenience for the per-row route. */
export type { IModelVerificationStatus }
