/**
 * The role lines of the credential manifest the planner and generator
 * prompts show the agent.
 *
 * Both prompts list each saved login, then its steps. The header lines were
 * written twice, identically; they live here so the two prompts can't
 * describe the same login two ways. A sibling of `setupPageInstruction.ts`,
 * which both prompts share the same way.
 *
 * A login can list several roles. Each one gets its own line, so an agent
 * looking up a role finds it, and a line after them says they are one login
 * with one sign-in, so the agent does not sign in once per role.
 */
export function credentialRoleLines(c: { roles?: readonly string[]; label?: string }): string[] {
  const roles = c.roles ?? []
  const label = c.label?.trim()
  if (roles.length <= 1) {
    const header = roles[0] || label || '(unnamed)'
    return [`- role=${header}${label && label !== header ? ` · ${label}` : ''}`]
  }
  return [
    ...roles.map(r => `- role=${r}${label ? ` · ${label}` : ''}`),
    `  (these ${roles.length} roles are one login: they share its sign-in and the steps below)`,
  ]
}
