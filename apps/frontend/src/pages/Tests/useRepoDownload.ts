/**
 * Download an application's tests as a zip locked with a passphrase: the
 * whole application, or one variant (Export Tests).
 *
 * Split out of `DownloadRepoButton` because the action moved into
 * a menu, and a menu item cannot carry the button's inline error span —
 * the menu has closed by the time the request fails. The guard, the
 * loading flag and the request are the parts worth keeping; where the
 * failure is shown is the caller's business.
 *
 * `DownloadRepoButton` was the only other caller and went with the change,
 * so this is the one download path rather than one per shape.
 *
 * With a variant it asks the variant export, which returns only that
 * variant's tests, Test Data and logins, with their secrets, and no
 * history. Without one it asks the application export, which returns every
 * variant with full history. Both lock every file with the passphrase,
 * which is sent in the request's body, never its address, so it stays out
 * of server logs and browser history.
 */
import { useState } from 'react'
import { DownloadError, downloadFromUrl } from '@/lib/downloadFromUrl'
import { workspaceApiUrl } from '@/lib/api'

/** How a download ended. A failure carries the HTTP status when the server
 * answered, so a caller can show the server's reason for an expected
 * refusal (409: nothing to download yet) and its own message otherwise. */
export type RepoDownloadResult =
  | { ok: true }
  | { ok: false; status?: number; message: string }

export interface RepoDownload {
  /** Start the download, locked with `passphrase`. Never throws; a caller
   * that shows its own message reads the result. */
  download: (passphrase: string) => Promise<RepoDownloadResult>
  loading: boolean
  /** The last failure, or null. A caller rendering inline reads this; one
   * using a toast can ignore it and read `download`'s result. */
  error: string | null
}

export function useRepoDownload(applicationId: string, variantId?: string): RepoDownload {
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function download(passphrase: string): Promise<RepoDownloadResult> {
    // Guard re-entrancy: the trigger is disabled while loading, but a very
    // fast double-click can fire before that re-renders — without this it
    // is two downloads. A menu item cannot be
    // disabled mid-click at all, so the guard matters more here than it
    // did on the button.
    if (loading || !applicationId) return { ok: false, message: 'No application selected' }
    setLoading(true)
    setError(null)
    try {
      // Workspace-scoped: the applications router mounts under
      // /api/workspaces/:workspaceId/…, so the URL needs the active
      // workspace prefix. The filename comes from Content-Disposition.
      const path = variantId
        ? `applications/${applicationId}/variants/${variantId}/tests.zip`
        : `applications/${applicationId}/repo.zip`
      await downloadFromUrl(workspaceApiUrl(path), variantId ? 'tests.zip' : 'repo.zip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passphrase }),
      })
      return { ok: true }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setError(message)
      return { ok: false, status: err instanceof DownloadError ? err.status : undefined, message }
    } finally {
      setLoading(false)
    }
  }

  return { download, loading, error }
}
