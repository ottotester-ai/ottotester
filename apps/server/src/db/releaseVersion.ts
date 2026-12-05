/**
 * Reading and comparing exact release numbers (`vX.Y.Z`).
 *
 * Split out of `versionGuard.ts` so code that only needs to compare two
 * release numbers does not load the settings model along with them. The
 * new-release check's GitHub reader is the case in point: a plain helper
 * in `infrastructure/` must not reach the database. `versionGuard.ts`
 * re-exports all three, so its importers are unchanged.
 *
 * Only an exact release counts. A development build, a post-tag
 * description such as `v0.4.0-7-g1a2b`, a prerelease or an unset value
 * reads as none.
 */

const RELEASE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

/** `raw` as an exact release, or null when it is not one. Takes no
 * default on purpose: a missing stored version must read as "none", and a
 * default parameter would quietly substitute the running release for it. */
export function parseRelease(raw: string | undefined | null): string | null {
  const value = raw ?? ''
  return RELEASE.test(value) ? value : null
}

/** The running release, or null when this build is not an exact release. */
export function runningRelease(): string | null {
  return parseRelease(process.env.BUILD_VERSION)
}

/** Compares two exact releases: negative when `a` is older, zero when the
 * same, positive when newer. */
export function compareReleases(a: string, b: string): number {
  const pa = RELEASE.exec(a)
  const pb = RELEASE.exec(b)
  if (!pa || !pb) throw new Error(`Not an exact release: ${pa ? b : a}`)
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i])
    if (d !== 0) return d
  }
  return 0
}
