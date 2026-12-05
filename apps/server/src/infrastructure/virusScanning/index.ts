/**
 * virusScanning — capability-shaped virus-scanner abstraction.
 *
 * The orchestrator imports from this barrel — `fileCell.ts` reads
 * `getVirusScanner` + the `VirusScanner` interface from here and
 * never imports the concrete `ClamAvScanner` / `MockScanner` files
 * directly. Adding a future implementation (VirusTotal, AWS
 * GuardDuty, …) is a new leaf file + a `factory.ts` selector entry;
 * no orchestrator change.
 */
export { getVirusScanner, resetVirusScannerForTests } from './factory.js'
export type { VirusScanner, ScanResult, ScannerHealth } from './types.js'
