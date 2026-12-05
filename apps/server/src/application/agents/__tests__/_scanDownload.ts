/**
 * A stand-in for the app scan's guarded download, shared by the scanner
 * tests that check what the scan does with a page rather than how it
 * downloads one.
 *
 * Those tests scan real-looking addresses (`https://simpler.grants.gov/`)
 * because what they check depends on the address, so a loopback server
 * can't stand in. Each one mocks the link-fetch module's
 * `fetchRemoteDocument` with a `vi.fn()` and answers it with a page from
 * here. `vi.mock` has to sit in each test file, so only the answers are
 * shared:
 *
 *   const download = vi.hoisted(() => ({ fetchRemoteDocument: vi.fn() }))
 *   vi.mock('@server/infrastructure/urlFetch/index.js', async (importOriginal) => ({
 *     ...(await importOriginal<typeof import('@server/infrastructure/urlFetch/index.js')>()),
 *     fetchRemoteDocument: download.fetchRemoteDocument,
 *   }))
 *
 * How the scan downloads, the address rule included, is tested against a
 * real loopback server in `scannerAddressGuard.test.ts`.
 */
import type { IncomingHttpHeaders } from 'node:http'
import type { Mock } from 'vitest'
import type { FetchRemoteDocumentResult } from '@server/infrastructure/urlFetch/index.js'

export interface ScanPage {
  html: string
  status?: number
  headers?: IncomingHttpHeaders
  /** Where the download landed. Defaults to the address asked for. */
  finalUrl?: string
}

/** What the guarded download returns for `page`, asked for at `url`. */
export function downloaded(url: string, page: ScanPage): FetchRemoteDocumentResult {
  const headers = page.headers ?? { 'content-type': 'text/html' }
  return {
    bytes: Buffer.from(page.html, 'utf-8'),
    contentType: String(headers['content-type'] ?? '').toLowerCase(),
    finalUrl: page.finalUrl ?? url,
    status: page.status ?? 200,
    headers,
  }
}

/** Answer every download, the page and any bundle, with `page`. */
export function answerEveryDownload(mock: Mock, page: ScanPage): void {
  mock.mockImplementation(async (url: string) => downloaded(url, page))
}
