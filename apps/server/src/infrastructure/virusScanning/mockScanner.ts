/**
 * mockScanner — dev-only no-op VirusScanner.
 *
 * Returns `'clean'` for every buffer except the EICAR test signature
 * (which we recognize and report as infected so an operator running
 * with `VIRUS_SCANNER=mock` can still verify the upload pipeline
 * handles infected files correctly).
 *
 * NEVER use in production. The factory selects this implementation
 * only when `VIRUS_SCANNER=mock` is set explicitly — the empty/unset
 * env value falls through to ClamAV. To make a stray production
 * config drift visible, this scanner logs a WARN on every scan call.
 * A WARN-per-upload is intentionally noisy: an operator that
 * accidentally rolls out with `VIRUS_SCANNER=mock` would see the logs
 * fill up immediately.
 *
 * Layer placement: infrastructure leaf — same shape as
 * `clamavScanner.ts`. The orchestrator never imports this directly.
 */
import type { ScanResult, ScannerHealth, VirusScanner } from './types.js'

/** Canonical EICAR test signature — the standard 68-byte ASCII pattern
 * every AV engine on the planet flags as infected. Recognizing it
 * here lets the dev workflow exercise the infected-rejection path
 * end-to-end without standing up a real clamd. */
const EICAR_SIGNATURE =
  'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'

export class MockScanner implements VirusScanner {
  readonly provider = 'mock'

  async scan(buffer: Buffer): Promise<ScanResult> {
    // The WARN is the point — see file-header doc. Routing through
    // `console.warn` (not a structured logger) keeps the noise
    // visible in every transport (compose tail, journald, S3 log
    // ingest) without depending on a logger module.
    // eslint-disable-next-line no-console
    console.warn(
      '[virusScanning] mock scanner invoked — DO NOT use in production. ' +
        `Set VIRUS_SCANNER=clamav (or unset) to enable real scanning.`,
    )
    if (buffer.includes(EICAR_SIGNATURE)) {
      return { kind: 'infected', signatures: ['Eicar-Test-Signature'] }
    }
    return { kind: 'clean' }
  }

  async healthCheck(): Promise<ScannerHealth> {
    return {
      reachable: true,
      provider: this.provider,
      // No real engine, no signature DB — the version string makes
      // the situation explicit when the admin panel ships.
      version: 'mock (no real scanning)',
    }
  }
}
