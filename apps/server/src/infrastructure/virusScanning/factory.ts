/**
 * virusScanning/factory — resolves the active VirusScanner from env.
 *
 * Selector. `VIRUS_SCANNER` env var:
 *   - `clamav` (default) — `ClamAvScanner` against the sidecar at
 *     `CLAMAV_HOST`:`CLAMAV_PORT` with `CLAMAV_TIMEOUT_MS`.
 *   - `mock`             — `MockScanner` (dev-only).
 *   - any other value    — throws at boot so a typo can't silently
 *                          fall through to the wrong implementation.
 *
 * orgId argument. The signature is `getVirusScanner({ orgId })` from
 * day one even though Slice 1 ignores `orgId` and reads the deploy-
 * wide env. When the per-org admin slice lands, the cascade becomes
 * "per-org override → env default → built-in ClamAV" without
 * orchestrator changes — the orchestrator already passes `orgId` on
 * every call. Marked underscore-prefix here so the unused-arg lint
 * doesn't flag it.
 *
 * Caching. One scanner instance per provider selection, reused across
 * calls (the ClamAvScanner holds a TCP-pool-shaped clamd connection;
 * rebuilding per call would churn sockets).
 */
import { ClamAvScanner, type ClamAvScannerConfig } from './clamavScanner.js'
import { MockScanner } from './mockScanner.js'
import type { VirusScanner } from './types.js'

interface GetVirusScannerArgs {
  /** Owning org of the upload being scanned. Reserved for the planned
   * per-org admin setting; ignored for now — every
   * org gets the same env-selected scanner. */
  orgId: string
}

let cached: VirusScanner | undefined

/** Resolve the active scanner. Singleton-per-process; the cache is
 * orgId-agnostic in Slice 1 (the per-org cascade will land later). */
export function getVirusScanner(_args: GetVirusScannerArgs): VirusScanner {
  if (!cached) cached = buildFromEnv()
  return cached
}

/** Test-only: drop the cached instance so the next call re-reads
 * env. Not used in production code. */
export function resetVirusScannerForTests(): void {
  cached = undefined
}

function buildFromEnv(): VirusScanner {
  const selector = (process.env.VIRUS_SCANNER ?? 'clamav').trim().toLowerCase()

  if (selector === 'mock') {
    return new MockScanner()
  }
  if (selector === 'clamav') {
    return new ClamAvScanner(readClamAvConfig())
  }
  throw new Error(
    `Unknown VIRUS_SCANNER value "${selector}" — expected 'clamav' or 'mock'`,
  )
}

function readClamAvConfig(): ClamAvScannerConfig {
  const host = (process.env.CLAMAV_HOST ?? 'clamav').trim()
  const port = parsePositiveInt(process.env.CLAMAV_PORT, 3310)
  const timeoutMs = parsePositiveInt(process.env.CLAMAV_TIMEOUT_MS, 30_000)
  return { host, port, timeoutMs }
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback
  const parsed = Number.parseInt(raw.trim(), 10)
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback
  return parsed
}
