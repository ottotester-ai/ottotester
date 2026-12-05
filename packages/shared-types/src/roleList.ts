/**
 * A saved login's role names, shared by the Credentials screen and the
 * server's save.
 *
 * ## Why this is here
 *
 * A saved login can list several roles, typed into one box and separated
 * by commas or semicolons. The screen splits the text into names to show
 * each as its own label and to send them; the server cleans the names it
 * is sent the same way before it stores them. Two copies of the cleaning
 * rule would sooner or later let the labels a person sees differ from the
 * roles that get stored. This package is already imported by both, which
 * is the case its own docstring reserves it for; functions rather than
 * types are the same stretch of the name `runTimeouts.ts` already makes.
 */

/**
 * A role name folded the way role matching compares it: no surrounding
 * spaces, no capitals. Spaces inside the name still count. The server's
 * `normalizeRole` and the Credentials screen both use it, so a role the
 * screen calls a duplicate is one the server refuses too.
 */
export function foldRoleName(role: string | null | undefined): string {
  return (role ?? '').trim().toLowerCase()
}

/**
 * Role names cleaned the way role matching folds them: each trimmed, empty
 * ones and non-strings dropped, and a repeat that differs from an earlier
 * name only in capitals or surrounding spaces dropped, keeping the first
 * spelling. Spaces inside a name stay as typed. Splits nothing: a single
 * name holding a comma, saved before lists existed, stays whole.
 */
export function cleanRoleNames(names: readonly unknown[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const n of names) {
    if (typeof n !== 'string') continue
    const name = n.trim()
    if (!name) continue
    const folded = foldRoleName(name)
    if (seen.has(folded)) continue
    seen.add(folded)
    out.push(name)
  }
  return out
}

/**
 * The roles in a role box's text, in the order typed: split on commas and
 * semicolons, then cleaned by `cleanRoleNames`.
 */
export function parseRoleList(text: string | null | undefined): string[] {
  return cleanRoleNames((text ?? '').split(/[,;]/))
}

/**
 * How a message names a saved login: its display name, else its roles,
 * else its username.
 */
export function describeSavedLogin(login: {
  label?: string
  roles: readonly string[]
  steps: ReadonlyArray<{ username?: string }>
}): string {
  return login.label?.trim() || login.roles.join(', ') || login.steps[0]?.username || 'another credential'
}

/**
 * The refusal when a role is on two saved logins: a headline naming the
 * role and the login that already has it, and what to do about it. The
 * screen quotes the names with curly quotes and the server with straight
 * ones, so the caller passes its pair.
 */
export function duplicateRoleMessage(
  role: string,
  owner: string,
  quotes: readonly [string, string] = ['"', '"'],
): { title: string; detail: string } {
  const [open, close] = quotes
  return {
    title: `${open}${role.trim()}${close} is already a role on the credential ${open}${owner}${close}`,
    detail: 'A role can be on only one credential in this variant. Remove it from one of them, then save.',
  }
}

/**
 * Who still signs in with a saved login, as "6 tests and 1 sign-in step",
 * with the verb that agrees with it. Null when nothing does.
 */
export function loginUseWording(use: { tests: number; signInSteps: number }): { who: string; verb: 'sign' | 'signs' } | null {
  if (use.tests + use.signInSteps === 0) return null
  const parts: string[] = []
  if (use.tests > 0) parts.push(`${use.tests} test${use.tests === 1 ? '' : 's'}`)
  if (use.signInSteps > 0) parts.push(`${use.signInSteps} sign-in step${use.signInSteps === 1 ? '' : 's'}`)
  return { who: parts.join(' and '), verb: use.tests + use.signInSteps === 1 ? 'signs' : 'sign' }
}
