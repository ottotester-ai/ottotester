/**
 * Decide, before a run starts, every way sign-in might be reached — in order.
 *
 * WHY THIS IS NOT THE PLACE THAT PICKS A WINNER.
 * Whether a saved address actually reaches the provider is only knowable by
 * opening it. So this builds a candidate list and the runtime attempts them in
 * order, falling through when one fails. A builder that returned a single
 * "chosen" route would be pretending to know something it cannot.
 *
 * What it CAN decide is which candidates are structurally impossible — a
 * recording for a different provider, one already marked stale, one whose
 * shape a newer reader does not understand. Those never reach the runtime, and
 * they are reported as skips rather than dropped so the run log can say why a
 * recording went unused.
 *
 * Precedence, first usable wins:
 *
 *   1. an address the tester typed        — deliberate human instruction
 *   2. a recorded sign-in path            — evidence of a path that worked
 *   3. an address of unknown origin       — legacy rows; provenance unknown
 *   4. an address discovery wrote
 *   5. (Slice 3 appends the runtime probe here)
 *
 * A typed address stays first because it is the one input someone chose on
 * purpose. A recording outranks an unknown-origin address deliberately: a
 * recording is evidence that a path worked, while an address nobody can prove
 * was chosen is evidence of nothing — and an address nobody chose, blocking
 * the mechanism that works, is exactly the failure this plan exists to prevent.
 */
import type { RecordedSignInNavigation, RecordedSignInStep } from '@server/types/index.js'

/** Schema versions this reader understands. A recording stamped newer than
 * anything here is skipped rather than guessed at. */
export const SUPPORTED_SIGN_IN_NAVIGATION_SCHEMAS: readonly number[] = [1]

export type SignInRoute =
  | { type: 'address'; source: 'operator' | 'legacy' | 'discovered'; url: string }
  | { type: 'recording'; recordingId: string; recording: RecordedSignInNavigation }

export type SignInRouteSkipReason =
  /** Marked stale by an earlier replay failure; waiting on a re-capture. */
  | 'already-stale'
  /** Stamped by a newer writer than this reader understands. */
  | 'unsupported-schema'
  /** Missing an id, an unparseable start, or a step this reader cannot render. */
  | 'invalid-recording'
  /** Captured for a different provider than the one now installed. */
  | 'provider-mismatch'

export interface SignInRouteSkip {
  reason: SignInRouteSkipReason
  detail?: string
}

export interface SignInRoutePlan {
  routes: SignInRoute[]
  skipped: SignInRouteSkip[]
}

export interface BuildSignInRoutePlanInput {
  /** The credential's saved address and where it came from. `undefined`
   * source means legacy — present, but nothing proves who chose it. */
  savedAddress?: { url?: string; source?: 'operator' | 'discovered' }
  recording?: RecordedSignInNavigation
  /** The curated provider installed for this role (`sourceLibraryId`). The
   * comparison value is deliberately what is SELECTED on the fixture plan,
   * not anything "detected" — an execute-only run detects nothing. */
  providerKey?: string
}

/** A step is renderable when it matches a shape the emitter can produce. Kept
 * here rather than imported from the renderer so a malformed row is rejected
 * at planning time instead of producing broken source later. */
function isRenderableStep(step: RecordedSignInStep): boolean {
  if (!step || step.action !== 'click' || !step.locator) return false
  const loc = step.locator
  if (loc.type === 'role') return Boolean(loc.role) && typeof loc.name === 'string' && loc.name.length > 0
  if (loc.type === 'text') return typeof loc.text === 'string' && loc.text.length > 0
  return false
}

function parses(url: string | undefined): boolean {
  if (!url) return false
  try {
    new URL(url)
    return true
  } catch {
    return false
  }
}

/**
 * Why a recording cannot be used, or null when it can.
 *
 * Every reason here is deterministic and permanent for THIS recording — none
 * of them is evidence gathered by attempting it, so none of them marks it
 * stale. `already-stale` is a consequence of a previous failure rather than a
 * new one, and the rest are replaced wholesale by the next capture.
 */
export function findRecordingSkipReason(
  recording: RecordedSignInNavigation | undefined,
  providerKey: string | undefined,
): SignInRouteSkip | null {
  if (!recording) return null
  if (recording.staleAt) return { reason: 'already-stale' }
  if (!SUPPORTED_SIGN_IN_NAVIGATION_SCHEMAS.includes(recording.schemaVersion)) {
    return { reason: 'unsupported-schema', detail: `recorded with version ${recording.schemaVersion}` }
  }
  if (!recording.recordingId) return { reason: 'invalid-recording', detail: 'no recording id' }
  if (!parses(recording.startUrl)) return { reason: 'invalid-recording', detail: 'start address is not a valid URL' }
  if (!recording.steps?.length) return { reason: 'invalid-recording', detail: 'no steps' }
  if (!recording.steps.every(isRenderableStep)) return { reason: 'invalid-recording', detail: 'a step is not replayable' }
  // Only compared when a provider is actually installed; an absent providerKey
  // means nothing to disagree with rather than a mismatch.
  if (providerKey && recording.providerKey !== providerKey) {
    return { reason: 'provider-mismatch', detail: `recorded for ${recording.providerKey}` }
  }
  return null
}

/**
 * The single "is this recording usable?" test, shared by every caller that
 * needs it (the route plan, the runtime preflight, the save-time requirement
 * relax, the credential-screen signal). A recording is usable when it EXISTS
 * and `findRecordingSkipReason` finds no reason to skip it.
 *
 * The existence check is load-bearing: `findRecordingSkipReason(undefined)`
 * returns null ("nothing to skip"), which is NOT the same as "there is a
 * usable recording". Routing every caller through here keeps that trap in one
 * place instead of scattered `=== null` checks.
 */
export function isUsableRecording(
  recording: RecordedSignInNavigation | undefined,
  providerKey: string | undefined,
): boolean {
  return !!recording && findRecordingSkipReason(recording, providerKey) === null
}

export function buildSignInRoutePlan(input: BuildSignInRoutePlanInput): SignInRoutePlan {
  const routes: SignInRoute[] = []
  const skipped: SignInRouteSkip[] = []

  const url = input.savedAddress?.url?.trim()
  const hasAddress = Boolean(url) && parses(url)
  // Absence of a source is NOT proof of anything, so it is its own tier rather
  // than being treated as operator-typed. Treating it as operator-typed is
  // what let an address nobody chose outrank everything else.
  const source = input.savedAddress?.source

  if (hasAddress && source === 'operator') {
    routes.push({ type: 'address', source: 'operator', url: url! })
  }

  const skip = findRecordingSkipReason(input.recording, input.providerKey)
  if (skip) skipped.push(skip)
  else if (input.recording) {
    routes.push({ type: 'recording', recordingId: input.recording.recordingId, recording: input.recording })
  }

  if (hasAddress && source === undefined) {
    routes.push({ type: 'address', source: 'legacy', url: url! })
  }
  if (hasAddress && source === 'discovered') {
    routes.push({ type: 'address', source: 'discovered', url: url! })
  }

  return { routes, skipped }
}

/**
 * One line per route for the run log, identifying routes by what they are
 * rather than printing full addresses.
 *
 * Sign-in URLs carry OAuth `state`, SAML parameters, invitation tokens, and
 * tenant identifiers, so only origin + pathname is shown.
 */
export function describeRoute(route: SignInRoute): string {
  if (route.type === 'recording') {
    return `recording/${route.recordingId} (${route.recording.steps.length} step(s) from ${safeUrl(route.recording.startUrl)})`
  }
  return `address/${route.source} (${safeUrl(route.url)})`
}

export function safeUrl(raw: string): string {
  try {
    const u = new URL(raw)
    return `${u.origin}${u.pathname}`
  } catch {
    return '(unreadable address)'
  }
}
