/**
 * clamavScanner — VirusScanner backed by a ClamAV sidecar over TCP.
 *
 * One concrete implementation of the `VirusScanner` capability.
 * The default in production; the upload
 * orchestrator depends on the `VirusScanner` interface, not on this
 * class — swapping to a different provider lands as a new file in
 * this directory.
 *
 * Transport. clamd listens on TCP 3310 inside the sidecar container.
 * The `clamscan` npm package wraps the protocol; we configure it for
 * TCP-only (no `clamscan` binary on disk, no `localFallback`) so a
 * misconfiguration surfaces as a connection error rather than a
 * silently-binary scan with stale signatures.
 *
 * Scanner-unavailable behavior. Per a locked security design decision,
 * a scanner outage is an EXPLICIT failure —
 * never bypassed. clamscan's `isInfected` rejects with a
 * `NodeClamError` on connection refused / timeout / signature DB
 * failure; we translate every such failure into `{ kind:
 * 'scannerUnavailable', reason }`. The orchestrator then surfaces a
 * 503 to the upload route. No code path turns an outage into a clean
 * verdict.
 *
 * Layer placement: infrastructure (talks to a remote socket; no
 * domain knowledge). Module name is the capability; this leaf file
 * names the implementation.
 */
import { Readable } from 'node:stream'

import NodeClam from 'clamscan'

import type { ScanResult, ScannerHealth, VirusScanner } from './types.js'

export interface ClamAvScannerConfig {
  /** Hostname or IP of the clamd sidecar. */
  host: string
  /** TCP port clamd is listening on. */
  port: number
  /** Socket-level timeout in milliseconds for each scan / ping. */
  timeoutMs: number
}

export class ClamAvScanner implements VirusScanner {
  readonly provider = 'clamav'
  // Lazy init — the constructor only stores config; the actual TCP
  // connect runs on first `scan` / `healthCheck`. Lets the process
  // boot even when clamd isn't reachable yet (compose start order),
  // and lets `healthCheck()` surface the unreachable state cleanly.
  private clamPromise: Promise<NodeClam> | null = null

  constructor(private readonly cfg: ClamAvScannerConfig) {}

  /** Lazily build the NodeClam instance. Wrapped in a singleton
   * promise so concurrent first-callers all wait on the same init
   * rather than each opening their own. */
  private getClam(): Promise<NodeClam> {
    if (!this.clamPromise) {
      // Casting to `any` because `clamscan`'s typings declare
      // `host`/`port` as `string|boolean`/`number|boolean` — a quirk
      // of the upstream type generator, not our problem. Runtime
      // accepts ordinary string/number.
      const opts: import('clamscan').Options = {
        clamdscan: {
          host: this.cfg.host,
          port: this.cfg.port,
          timeout: this.cfg.timeoutMs,
          // Hard-fail if clamd is unreachable. Without this clamscan
          // would silently fall back to its on-disk `clamscan`
          // binary, which is NOT installed in the backend container
          // — leaving us with no signal that the sidecar isn't
          // wired up.
          localFallback: false,
        },
        clamscan: {
          // The on-disk binary path is irrelevant for TCP-only mode
          // but the upstream package fingerprints presence at init
          // time; mark inactive explicitly.
          active: false,
        },
        preference: 'clamdscan',
      }
      this.clamPromise = new NodeClam().init(opts).catch((err) => {
        // Reset on init failure so the next call retries (transient
        // sidecar startup delay shouldn't poison the process).
        this.clamPromise = null
        throw err
      })
    }
    return this.clamPromise
  }

  async scan(buffer: Buffer): Promise<ScanResult> {
    let clam: NodeClam
    try {
      clam = await this.getClam()
    } catch (err) {
      return {
        kind: 'scannerUnavailable',
        reason: `clamd init failed: ${errMessage(err)}`,
      }
    }

    try {
      // Stream the buffer to clamd via the `scanStream` API — keeps
      // the payload off disk and inside one TCP turn.
      const stream = Readable.from(buffer)
      const result = await clam.scanStream(stream)
      if (result.isInfected) {
        return {
          kind: 'infected',
          // `viruses` is the canonical signature list returned by
          // clamd. Always non-empty on an `isInfected: true`
          // verdict; we coerce a defensive empty-array to a single
          // `'unknown'` marker so downstream logging never sees
          // `signatures: []`.
          signatures: result.viruses.length > 0 ? result.viruses : ['unknown'],
        }
      }
      return { kind: 'clean' }
    } catch (err) {
      // Connection refused, timeout, signature DB load failure —
      // every transport error becomes 'scannerUnavailable'. Never
      // map a transport failure to 'clean'.
      return {
        kind: 'scannerUnavailable',
        reason: `clamd scan failed: ${errMessage(err)}`,
      }
    }
  }

  async healthCheck(): Promise<ScannerHealth> {
    let clam: NodeClam
    try {
      clam = await this.getClam()
    } catch (err) {
      return {
        reachable: false,
        provider: this.provider,
        reason: `clamd init failed: ${errMessage(err)}`,
      }
    }

    const started = Date.now()
    try {
      // `ping()` is clamd's lightweight liveness probe. Resolves to
      // a Socket on success; we throw away the socket and just use
      // the resolution as a reachability signal.
      const socket = await clam.ping()
      // Best-effort: tell the socket we're done so the file
      // descriptor releases promptly. Ignore errors — the only
      // failure path is "already closed", which is fine.
      try { socket.end() } catch { /* ignore */ }
      const latencyMs = Date.now() - started
      let version: string | undefined
      try {
        version = await clam.getVersion()
      } catch {
        // Version probe is best-effort; reachability is the load-
        // bearing signal.
      }
      return {
        reachable: true,
        provider: this.provider,
        version,
        latencyMs,
      }
    } catch (err) {
      return {
        reachable: false,
        provider: this.provider,
        reason: `clamd ping failed: ${errMessage(err)}`,
      }
    }
  }
}

function errMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}
