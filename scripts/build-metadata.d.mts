/**
 * Type declarations for build-metadata.mjs.
 *
 * The script is plain zero-dep Node ESM with JSDoc — it has no
 * compile step of its own. This hand-written declaration lets the
 * frontend's `vite.config.ts` import `computeChangeList` under
 * `tsc -b` without an `implicitly has an 'any' type` error, and
 * without flipping `allowJs` on (which would make the composite
 * `tsc -b` try to *emit* the .mjs). Keep it in sync with the
 * exported surface of build-metadata.mjs.
 */

/** The auto-generated change list — "what's in this build since the
 * last release". */
export type ChangeList = {
  /** Last release tag the list is diffed against — empty when no tag
   * is reachable (e.g. a `.git`-less source tree). */
  since: string
  groups: { new: string[]; fixed: string[]; other: string[] }
  /** Count of entries beyond CHANGES_CAP. */
  overflow: number
}

/** Total change-list entries surfaced before overflow kicks in. */
export const CHANGES_CAP: number

/** Parse conventional-commit subject lines (newest first) into the
 * grouped, capped change list. Pure — no git, no filesystem. */
export function parseChangeList(subjects: string[]): {
  groups: ChangeList['groups']
  overflow: number
}

/** Compute the change list since the last release tag from the host's
 * git history. Empty `since` + empty groups on a `.git`-less tree. */
export function computeChangeList(): ChangeList

/** Compute the full build metadata derived from git at this moment. */
export function computeBuildMetadata(): {
  version: string
  buildNumber: string
  changes: ChangeList
}
