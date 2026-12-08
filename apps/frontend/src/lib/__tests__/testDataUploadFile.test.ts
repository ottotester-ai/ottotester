/**
 * A file uploaded into a Test Data cell (`testDataSetsAPI.uploadFile`): it
 * reports bytes sent as it goes, is sent the way `apiFetch` sends every
 * other request (cookies, and the Global Admin header only when that mode
 * is on), reads a refusal as the server's plain message, and stops when
 * cancelled.
 *
 * `XMLHttpRequest` is replaced with a stand-in the test drives, so no
 * request leaves the test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearSuperadminMode, setSuperadminMode } from '@/auth/superadminMode'
import { setActiveWorkspaceId } from '../workspace'
import { testDataSetsAPI } from '../api'

/** The request the upload made, which the test answers by hand. */
class FakeXhr {
  static last: FakeXhr
  method = ''
  url = ''
  withCredentials = false
  headers: Record<string, string> = {}
  body: unknown
  status = 0
  responseText = ''
  aborted = false
  upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null; onload: (() => void) | null } = { onprogress: null, onload: null }
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  onabort: (() => void) | null = null
  constructor() { FakeXhr.last = this }
  open(method: string, url: string) { this.method = method; this.url = url }
  setRequestHeader(name: string, value: string) { this.headers[name.toLowerCase()] = value }
  send(body: unknown) { this.body = body }
  abort() { this.aborted = true; this.onabort?.() }
  progress(loaded: number, total: number) { this.upload.onprogress?.({ lengthComputable: true, loaded, total }) }
  /** Every byte has left the browser. */
  sent() { this.upload.onload?.() }
  answer(status: number, body: string) { this.status = status; this.responseText = body; this.onload?.() }
}

const FILE = new File(['hello'], 'id.pdf', { type: 'application/pdf' })
const REF = { sha256: 'abc', size: 5, originalName: 'id.pdf', detectedMime: 'application/pdf', uploadedMime: 'application/pdf', scanResult: 'clean', scanProvider: 'clamav', uploadedAt: '2026-12-08T00:00:00Z' }

beforeEach(() => {
  vi.stubGlobal('XMLHttpRequest', FakeXhr)
  setActiveWorkspaceId('ws-1')
  sessionStorage.clear()
})
afterEach(() => {
  vi.unstubAllGlobals()
  clearSuperadminMode()
  sessionStorage.clear()
})

describe('testDataSetsAPI.uploadFile', () => {
  it('reports bytes sent as they go, short of 1 until every byte is sent, then the saved file', async () => {
    const onProgress = vi.fn()
    const done = testDataSetsAPI.uploadFile('set-1', 'row-1', 'ID card', FILE, { onProgress })
    const xhr = FakeXhr.last
    expect(xhr.method).toBe('POST')
    expect(xhr.url).toMatch(/\/workspaces\/ws-1\/test-data-sets\/set-1\/rows\/row-1\/cells\/ID%20card\/file$/)
    expect((xhr.body as FormData).get('file')).toBe(FILE)
    xhr.progress(25, 100)
    xhr.progress(75, 100)
    xhr.progress(100, 100)
    expect(onProgress.mock.calls.map(c => c[0])).toEqual([0.25, 0.75, 0.99])
    xhr.sent()
    expect(onProgress).toHaveBeenLastCalledWith(1)
    xhr.answer(200, JSON.stringify({ file: REF }))
    await expect(done).resolves.toEqual(REF)
  })

  it('ignores a cancel once every byte is sent, and still returns the file the server saved', async () => {
    const controller = new AbortController()
    const done = testDataSetsAPI.uploadFile('set-1', 'row-1', 'ID card', FILE, { signal: controller.signal })
    const xhr = FakeXhr.last
    xhr.sent()
    controller.abort()
    expect(xhr.aborted).toBe(false)
    xhr.answer(200, JSON.stringify({ file: REF }))
    await expect(done).resolves.toEqual(REF)
  })

  it('sends cookies, and the Global Admin header only when that mode is on', async () => {
    const off = testDataSetsAPI.uploadFile('set-1', 'row-1', 'ID card', FILE)
    expect(FakeXhr.last.withCredentials).toBe(true)
    expect(FakeXhr.last.headers).not.toHaveProperty('x-superadmin-mode')
    FakeXhr.last.answer(200, JSON.stringify({ file: REF }))
    await off

    setSuperadminMode(true)
    const on = testDataSetsAPI.uploadFile('set-1', 'row-1', 'ID card', FILE)
    expect(FakeXhr.last.headers['x-superadmin-mode']).toBe('on')
    FakeXhr.last.answer(200, JSON.stringify({ file: REF }))
    await on
  })

  it("shows the server's plain message when it refuses the file, and its text when that isn't JSON", async () => {
    const refused = testDataSetsAPI.uploadFile('set-1', 'row-1', 'ID card', FILE)
    FakeXhr.last.answer(409, JSON.stringify({ error: 'busy', message: 'This file is being cleaned up. Upload it again in a minute.' }))
    await expect(refused).rejects.toThrow('This file is being cleaned up. Upload it again in a minute.')

    const plain = testDataSetsAPI.uploadFile('set-1', 'row-1', 'ID card', FILE)
    FakeXhr.last.answer(502, 'Bad gateway')
    await expect(plain).rejects.toThrow('Bad gateway')

    const empty = testDataSetsAPI.uploadFile('set-1', 'row-1', 'ID card', FILE)
    FakeXhr.last.answer(500, '')
    await expect(empty).rejects.toThrow('Failed to upload file cell (500)')
  })

  it('stops the request when cancelled, and rejects with an AbortError', async () => {
    const controller = new AbortController()
    const done = testDataSetsAPI.uploadFile('set-1', 'row-1', 'ID card', FILE, { signal: controller.signal })
    const xhr = FakeXhr.last
    controller.abort()
    expect(xhr.aborted).toBe(true)
    await expect(done).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('sends nothing when cancelled before it starts', async () => {
    const controller = new AbortController()
    controller.abort()
    const before = FakeXhr.last
    await expect(testDataSetsAPI.uploadFile('set-1', 'row-1', 'ID card', FILE, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(FakeXhr.last).toBe(before)
  })
})
