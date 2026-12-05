/**
 * virusScanning/types — the capability-shaped interface every scanner
 * implementation conforms to. The directory is named for what it does
 * (`virusScanning/`), not for any vendor (`clamav/`) — leaf files name
 * the implementation. The `fileCell` upload orchestrator depends on
 * this interface, never on a concrete scanner.
 *
 * The factory in `factory.ts` resolves the active implementation from
 * env. Its signature is `getVirusScanner({ orgId })` from day one even
 * though Slice 1 ignores `orgId` and reads the deploy-wide
 * `VIRUS_SCANNER` env — when the per-org admin slice lands, the
 * cascade becomes "per-org override → env default → built-in ClamAV"
 * without orchestrator changes.
 *
 * Layer placement: infrastructure (horizontal mechanical primitive a
 * different project would replicate verbatim). Per `CLAUDE.md` the
 * domain orchestrator (`domain/testDataSets/fileCell.ts`) imports this
 * module; the reverse direction is forbidden.
 */

/** Outcome of a single scan call. Discriminated union — every caller
 * MUST branch on `.kind` rather than coercing the result. The
 * `'scannerUnavailable'` variant is an explicit, MANDATORY failure
 * path: silent bypass on scanner outage would defeat the entire
 * defense (a locked design decision). */
export type ScanResult =
  | { kind: 'clean' }
  | {
      kind: 'infected'
      /** Names of the signatures the scanner matched (e.g.
       * `['Eicar-Test-Signature']` for the EICAR test file). At least
       * one entry; multi-signature hits are surfaced verbatim. */
      signatures: string[]
    }
  | {
      kind: 'scannerUnavailable'
      /** Operator-readable reason — connection refused, timeout,
       * signature-DB load failure. Surfaced verbatim in the upload
       * route's 503 response so the operator can self-diagnose. */
      reason: string
    }

/** Result of `healthCheck()` — the normalized shape every scanner
 * exposes for the admin UI panel (the panel itself is deferred, but the
 * shape lands now so a future admin slice doesn't have
 * to re-design per-provider). */
export interface ScannerHealth {
  /** True iff the scanner can answer a scan request right now. */
  reachable: boolean
  /** Provider identifier (`'clamav' | 'mock' | …`). Matches the value
   * that lands in a `FileRef.scanProvider` audit field. */
  provider: string
  /** Optional version string of the engine / signature DB. Format is
   * provider-specific (`'ClamAV 1.0.4/27098/Sun Feb …'` for ClamAV).
   * Absent when the implementation can't read its own version. */
  version?: string
  /** Optional last-update timestamp for the signature DB. Absent for
   * implementations without a DB (e.g. the mock). */
  signatureDbUpdatedAt?: Date
  /** Optional last-measured round-trip latency in milliseconds. */
  latencyMs?: number
  /** Operator-readable diagnostic when `reachable === false`. */
  reason?: string
}

/** The capability — every implementation conforms. */
export interface VirusScanner {
  /** Provider identifier — surfaces into `FileRef.scanProvider` so an
   * audit can answer "which engine declared this file clean?". The
   * factory uses this to verify the resolved implementation matches
   * the env selector. */
  readonly provider: string

  /** Scan a buffer. Returns a `ScanResult` — see the discriminated-
   * union doc. MUST NOT throw on a scanner outage; the
   * `'scannerUnavailable'` variant is the canonical signal. (A
   * genuine programming bug — calling without a connected socket
   * factory — may still throw; the orchestrator catches at the
   * outer boundary.) */
  scan(buffer: Buffer): Promise<ScanResult>

  /** Lightweight reachability + version probe. Same return shape on
   * every implementation so the future admin-UI panel is
   * provider-agnostic. Never throws — failures surface as
   * `{ reachable: false, reason }`. */
  healthCheck(): Promise<ScannerHealth>
}
