/**
 * Which kind of test a test-case row is, shared by the server and the
 * screens.
 *
 * ## Why this is here
 *
 * A fixture row is either a sign-in step, which signs a role in for the
 * tests that need it, or a data setup step, which provides a state other
 * tests require. The server draws that line to decide how to save and heal
 * a row; the test detail screen draws it to label the row. Two copies of
 * the rule would let a screen call a setup step a sign-in helper. This
 * package is already imported by both, as `roleList.ts` is for role names.
 *
 * A pure function over plain fields: it imports nothing from the server.
 */

/** Whether a row is a sign-in step: a fixture with a role and no
 * `stateId`. A state setup step can run as a role too, but is found by its
 * `stateId`. The one copy of this check, so every caller draws the line in
 * the same place. */
export function isSignInStep(tc: { type?: string | null; role?: string | null; stateId?: string | null }): boolean {
  return tc.type === 'fixture' && Boolean(tc.role) && !tc.stateId
}
