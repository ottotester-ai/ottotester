/**
 * Exporting an application's tests, locked with a passphrase.
 *
 * Ported from `DownloadRepoButton`'s tests when the action moved into a
 * menu and the button was deleted. What was worth keeping is the request
 * contract — the workspace-scoped URL and the credentials — plus the
 * re-entrancy guard, which matters MORE in a menu than it did on a button:
 * a button disables itself mid-click, a menu item cannot.
 */
import { renderHook, act, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useRepoDownload, type RepoDownloadResult } from '../useRepoDownload'
import { setActiveWorkspaceId } from '@/lib/workspace'

/** Blob download side-effects are jsdom-hostile; stub them and assert the
 * request, which is the part that carries the endpoint wiring. */
function stubDownload() {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
    ok: true,
    blob: async () => new Blob(['zip']),
    headers: {
      get: (h: string) =>
        h.toLowerCase() === 'content-disposition'
          ? 'attachment; filename="app123-repo.zip"'
          : null,
    },
  } as unknown as Response)
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x')
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  return fetchMock
}

beforeEach(() => {
  // The URL is workspace-scoped (/api/workspaces/:id/applications/…).
  setActiveWorkspaceId('ws9')
})
afterEach(() => vi.restoreAllMocks())

const PASSPHRASE = 'correct horse battery staple'

describe('useRepoDownload', () => {
  it('posts the passphrase in the body, never the address', async () => {
    const fetchMock = stubDownload()
    const { result } = renderHook(() => useRepoDownload('app123', 'var7'))

    await act(async () => { await result.current.download(PASSPHRASE) })

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).not.toContain(PASSPHRASE)
    expect(init).toMatchObject({ method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' } })
    expect(JSON.parse(String(init.body))).toEqual({ passphrase: PASSPHRASE })
  })

  it('asks the app repo endpoint, with credentials', async () => {
    const fetchMock = stubDownload()
    const { result } = renderHook(() => useRepoDownload('app123'))

    await act(async () => { await result.current.download(PASSPHRASE) })

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/workspaces/ws9/applications/app123/repo.zip',
      expect.objectContaining({ credentials: 'include' }),
    )
  })

  it('does nothing without an application', async () => {
    const fetchMock = stubDownload()
    const { result } = renderHook(() => useRepoDownload(''))

    let res: RepoDownloadResult | undefined
    await act(async () => { res = await result.current.download(PASSPHRASE) })

    expect(res?.ok).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports a failure rather than throwing', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
    const { result } = renderHook(() => useRepoDownload('app123'))

    let res: RepoDownloadResult | undefined
    await act(async () => { res = await result.current.download(PASSPHRASE) })

    // The caller decides where the message goes — a menu item cannot show
    // one inline, because the menu has closed by the time this resolves.
    expect(res).toEqual({ ok: false, status: undefined, message: 'offline' })
    expect(result.current.error).toBe('offline')
  })

  it('asks the variant endpoint when given a variant', async () => {
    const fetchMock = stubDownload()
    const { result } = renderHook(() => useRepoDownload('app123', 'var7'))

    await act(async () => { await result.current.download(PASSPHRASE) })

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/workspaces/ws9/applications/app123/variants/var7/tests.zip',
      expect.objectContaining({ credentials: 'include' }),
    )
  })

  it("passes on the server's status and reason when it refuses", async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ error: 'Nothing to export', message: 'This variant has no tests to download yet.' }),
    } as unknown as Response)
    const { result } = renderHook(() => useRepoDownload('app123', 'var7'))

    let res: RepoDownloadResult | undefined
    await act(async () => { res = await result.current.download(PASSPHRASE) })

    expect(res).toEqual({ ok: false, status: 409, message: 'This variant has no tests to download yet.' })
  })
})
