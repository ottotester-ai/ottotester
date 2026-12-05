/**
 * softCap — backend-side enforcement of the operator's run-artifact
 * retention setting.
 *
 * The S3 lifecycle rule is the durability layer (deletes objects past
 * `maxAgeDays`). This module is the defensive layer in front of it:
 * the read routes refuse to serve any object whose `lastModified` is
 * older than `maxAgeDays - SOFT_CAP_MARGIN_DAYS`, so a misconfigured
 * lifecycle rule (or a stale Put that hasn't propagated) can't
 * accidentally serve content past the operator's intended cutoff. The
 * one-week margin gives operators time to notice and fix lifecycle
 * drift before the soft cap starts blocking reads.
 *
 * Lives next to the storage seam (not in the route) so the same rule
 * applies regardless of which route serves the artifact and so unit
 * tests can pin the cutoff without spinning up Express.
 */
import {
  resolveRunArtifactMaxAgeDays,
} from '@server/db/models/AppSettings.js'

import type { RunArtifactStat } from './runArtifactStore.js'

/** Days of safety margin between the backend serving cap and the S3
 * lifecycle delete. Backend refuses to serve objects older than
 * `maxAgeDays - SOFT_CAP_MARGIN_DAYS`. Single source of truth —
 * imported by both `softCapBlocked` (the enforcement) and the admin
 * route (which surfaces the margin to the operator UI). */
export const SOFT_CAP_MARGIN_DAYS = 7

const MS_PER_DAY = 24 * 60 * 60 * 1000

export interface SoftCapDecision {
  /** True when the object is older than the soft cap allows; the
   * route should respond `410 Gone` rather than serving the bytes. */
  blocked: boolean
  /** The cutoff applied — `maxAgeDays - SOFT_CAP_MARGIN_DAYS`
   * (floored at 1 so the cap never crosses zero). Surfaced so the
   * caller can include a meaningful diagnostic in the response. */
  softCapDays: number
  /** Age of the object in whole days when `blocked` is true.
   * `undefined` when not blocked or when the artifact has no
   * `lastModified` (S3 head doesn't always populate it for legacy
   * objects); a missing timestamp falls through to "not blocked"
   * so the soft cap never refuses to serve an artifact we can't
   * date. Better to serve it than to incorrectly cap. */
  ageDays?: number
}

/** Evaluate whether the soft cap blocks serving this object. Pure;
 * reads the cache via `resolveRunArtifactMaxAgeDays()` but no I/O. */
export function softCapDecision(stat: RunArtifactStat): SoftCapDecision {
  const softCapDays = Math.max(
    1,
    resolveRunArtifactMaxAgeDays() - SOFT_CAP_MARGIN_DAYS,
  )
  // Missing lastModified → fall through to "not blocked." The S3
  // HeadObject contract always populates LastModified; the disk
  // store reads `mtime`. A surprising absence here is a real-bug
  // signal, not a retention signal — better to serve and surface
  // the diagnostic elsewhere than to falsely cap.
  if (!stat.lastModified) return { blocked: false, softCapDays }
  const ageMs = Date.now() - stat.lastModified.getTime()
  if (ageMs < 0) return { blocked: false, softCapDays }
  const ageDays = Math.floor(ageMs / MS_PER_DAY)
  if (ageDays > softCapDays) return { blocked: true, softCapDays, ageDays }
  return { blocked: false, softCapDays, ageDays }
}
