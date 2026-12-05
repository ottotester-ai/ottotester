/**
 * Whether a run reads the Set a link points at: not set aside, not
 * detached, and pointing at one.
 *
 * The one copy of the rule. A run picks a test's link by it
 * (`resolveBinding`), and the startup repair keeps the link a run reads, so
 * the two can't disagree. Apart from the repository, like `bindingDiff.ts`,
 * because it is pure and its readers' tests run without the model.
 */
export function isReadByRuns(
  binding: { archived?: boolean; wasOrphaned?: boolean; setId?: string | null },
): boolean {
  return !binding.archived && !binding.wasOrphaned && Boolean(binding.setId)
}
