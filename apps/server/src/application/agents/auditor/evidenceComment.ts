/**
 * Shared evidence-comment renderer used by both the auditor's
 * Phoenix-mirror write path (`auditor/stages/generator.ts` →
 * `flattenResultToDimensions` → score `comment`) and the
 * `scoresService` read path that flattens `bi.runScore` docs back
 * into the API response shape.
 *
 * Extracted here because the two call sites must produce
 * byte-identical comments — if the write and read shapes drift, API
 * consumers see different prose for the same underlying audit,
 * which is the kind of subtle inconsistency that erodes trust in
 * the dashboard. Centralizing in a single helper enforces the
 * lockstep contract at the type level rather than by code comment.
 */

/** Evidence-section shape. Structurally compatible with both the
 * auditor's zod-typed `AuditTestResult['evidence']` and the
 * Mongoose `IRunScore['evidence']` document field. */
export interface EvidenceSection {
  actionPerformed: string
  strongestAssertion: string
  behaviorEvidence: string
  flakeEvidence: string
  locatorEvidence: string
  maintainabilityEvidence: string
}

/** Flatten the per-test evidence section into a single multi-line
 * string. Used for the TQI score's `comment` field on Phoenix
 * annotations and as the comment surfaced on `ScoreEntry` rows in
 * the API response. Newlines stay literal — consumers render them
 * as-is. */
export function renderEvidenceComment(evidence: EvidenceSection): string {
  return [
    `Action: ${evidence.actionPerformed}`,
    `Strongest assertion: ${evidence.strongestAssertion}`,
    `Behavior evidence: ${evidence.behaviorEvidence}`,
    `Flake evidence: ${evidence.flakeEvidence}`,
    `Locator evidence: ${evidence.locatorEvidence}`,
    `Maintainability evidence: ${evidence.maintainabilityEvidence}`,
  ].join('\n')
}
