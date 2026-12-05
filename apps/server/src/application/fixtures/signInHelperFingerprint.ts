/**
 * Content-only fingerprint of a curated sign-in helper's runnable source,
 * plus the run-start upgrade decision it powers.
 *
 * Why a new hash and not the TestScript dedupe hash. The dedupe hash folds
 * in the test's display name, so a harmless library rename would change it
 * and make an untouched copy look edited — wrongly blocking its upgrade.
 * This fingerprint answers exactly one question: did the RUNNABLE helper
 * text change? So it hashes the substituted spec source and nothing else.
 * The copy site (which saves it) and run-start (which checks it) both route
 * through this one function (`fingerprintScriptSource`, in the script
 * module), so the two can never disagree on what "changed" means.
 */
import { fingerprintScriptSource } from '@server/domain/testScripts/scriptFingerprint.js'

export type HelperUpgradeDecision =
  | { action: 'skip' }
  | { action: 'upgrade'; catalogVersion: number }
  | { action: 'keep-edited'; catalogVersion: number }

/**
 * What to do with an already-installed AUTO-matched sign-in helper at run
 * start. Pure — the caller does the reads. Pinned copies never reach this
 * (they are filtered upstream), so it only ever sees auto-matched copies.
 *
 *   - up to date, or version unknown          → skip
 *   - behind AND hand-edited (a saved          → keep-edited (advise, do not
 *     fingerprint that no longer matches)        overwrite the edit)
 *   - behind AND untouched, OR no              → upgrade (re-copy current +
 *     fingerprint yet (an older copy)            restamp)
 *
 * A copy with no saved fingerprint is treated as upgradeable on purpose
 * (the owner's "catch everyone up now" call): we cannot prove it was
 * untouched, and one forced upgrade delivers the stranded fixes. From then
 * on it carries a fingerprint and its edits are protected.
 */
export function decideHelperUpgrade(input: {
  installedVersion: number | undefined
  catalogVersion: number | undefined
  savedFingerprint: string | undefined
  liveScriptCode: string | undefined
}): HelperUpgradeDecision {
  const { installedVersion, catalogVersion, savedFingerprint, liveScriptCode } = input
  if (installedVersion === undefined || catalogVersion === undefined) return { action: 'skip' }
  if (installedVersion >= catalogVersion) return { action: 'skip' }
  const edited =
    savedFingerprint !== undefined &&
    liveScriptCode !== undefined &&
    fingerprintScriptSource(liveScriptCode) !== savedFingerprint
  return edited ? { action: 'keep-edited', catalogVersion } : { action: 'upgrade', catalogVersion }
}
