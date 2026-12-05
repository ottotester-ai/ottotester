/**
 * The installer wizard's step decisions, as pure functions.
 *
 * The transitions the issue's acceptance criteria pin — where Back may go,
 * what a chosen provider leads to, what a key check leads to — kept out of the
 * React component and free of JSX, so `node --test` exercises them directly
 * (the test runner has no transform). `app.tsx` calls these; it does not
 * re-decide anything itself.
 *
 * The order: provider, then key, then model, then done. There is no question
 * about sharing scores: sharing is on unless `TELEMETRY_ENABLED=false` says
 * otherwise, and the README and the help page explain it. An OttoCloud key
 * skips the model question: setup asks OttoCloud for its picks instead.
 */

/** The first question once the configuration has loaded. */
export function firstPhase() {
  return 'provider'
}

/**
 * Where Back goes from a phase, or null when Back is not offered. Bounded to
 * the input steps: the key prompt and the model list go back to the provider
 * menu. Checking is mid-flight and everything after a write is committed.
 */
export function backTarget(phase) {
  return phase === 'key' || phase === 'model' ? 'provider' : null
}

/**
 * Where picking a provider leads. One that already has a real key asks before
 * overwriting it; otherwise straight to the key prompt.
 */
export function phaseAfterPick(existingIsReal) {
  return existingIsReal ? 'replace' : 'key'
}

/**
 * Where proving the key leads. A returnable problem goes back to the key step
 * with a reason the UI turns into a message; a clean result proceeds to
 * choosing the model.
 */
export function decideAfterCheck({ check }) {
  if (check.state === 'rejected') return { phase: 'key', reason: 'rejected' }
  if (check.state === 'unreachable') return { phase: 'key', reason: 'unreachable' }
  if (check.unverified) return { phase: 'confirm-email' }
  return { phase: 'suggest' }
}

/**
 * What a key press does on the confirm-your-email pause: Enter checks
 * again, s skips it, and anything else waits, so a stray press decides
 * nothing. The key is real either way, so skipping still finishes setup.
 */
export function answerAtConfirmEmail(input, key) {
  if (key?.return) return 'recheck'
  if (input?.toLowerCase() === 's') return 'skip'
  return null
}

/** Where a fresh look at the spending check leads: back to the pause while
 * the email is still unconfirmed, on to the model otherwise. */
export function decideAfterRecheck(reason) {
  return reason === 'unverified' ? { phase: 'confirm-email', still: true } : { phase: 'suggest' }
}

/**
 * Where a model suggestion leads (see `suggestModel` in steps.mjs). A model to
 * use goes to the write; a key of any supplier but OttoCloud asks the person
 * to pick from the key's list; a key whose list is empty or unreadable
 * goes back to the key step, so the person can try again or press Esc for
 * another provider, and nothing is written.
 */
export function decideAfterSuggest(suggestion) {
  if (suggestion.noList) return { phase: 'key', reason: 'no-models' }
  if (suggestion.needsPick) return { phase: 'model' }
  return { phase: 'write' }
}

/**
 * Where the flow goes once the provider settings are ready, whether the key
 * was freshly checked or an existing one was kept: they are written, then
 * done.
 *
 * There is no global-admin question: the first account created on the install
 * becomes the global admin. `INITIAL_SUPERADMINS` is still read for anyone who
 * sets it by hand.
 */
export function phaseAfterProvider() {
  return 'done'
}
