/**
 * Reading the newest published release from GitHub: which release counts
 * as newest, what the request carries, and that every failure comes back
 * as a plain reason instead of an exception.
 */
import { describe, expect, it, vi } from 'vitest'
import { fetchLatestRelease, newestRelease, RELEASE_LIST_MAX_PAGES, RELEASE_LIST_TIMEOUT_MS } from '../latestRelease.js'

function answer(body: unknown, status = 200): typeof fetch {
  return vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch
}

describe('newestRelease', () => {
  it('picks the highest version number, not the first listed', () => {
    const release = newestRelease([
      { tag_name: 'v1.3.0', published_at: '2026-11-01T10:00:00Z' },
      { tag_name: 'v1.2.5', published_at: '2026-11-03T10:00:00Z' },
    ])
    expect(release).toEqual({ version: 'v1.3.0', publishedAt: new Date('2026-11-01T10:00:00Z') })
  })

  it('compares by number, so v0.10.0 is newer than v0.9.9', () => {
    expect(newestRelease([{ tag_name: 'v0.9.9' }, { tag_name: 'v0.10.0' }])?.version).toBe('v0.10.0')
  })

  it('leaves out drafts, prereleases and tags that are not exact releases', () => {
    const release = newestRelease([
      { tag_name: 'v2.0.0', draft: true },
      { tag_name: 'v1.9.0', prerelease: true },
      { tag_name: 'v1.8.0-rc.1' },
      { tag_name: 'nightly' },
      { tag_name: 'v1.7.0' },
    ])
    expect(release?.version).toBe('v1.7.0')
  })

  it('returns null when nothing qualifies, and a null date when GitHub gives none', () => {
    expect(newestRelease([{ tag_name: 'v1.0.0', draft: true }])).toBeNull()
    expect(newestRelease([{ tag_name: 'v1.0.0' }])).toEqual({ version: 'v1.0.0', publishedAt: null })
  })
})

describe('fetchLatestRelease', () => {
  it('asks only for the public list, carrying nothing about the install', async () => {
    const saved = process.env.BUILD_VERSION
    process.env.BUILD_VERSION = 'v1.1.10'
    try {
      const fetchImpl = answer([{ tag_name: 'v1.1.11', published_at: '2026-11-02T10:00:00Z' }])
      const result = await fetchLatestRelease('example-org/ottotester', { fetchImpl })
      expect(result).toEqual({
        kind: 'found',
        release: { version: 'v1.1.11', publishedAt: new Date('2026-11-02T10:00:00Z') },
      })
      const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit]
      expect(url).toBe('https://api.github.com/repos/example-org/ottotester/releases?per_page=100')
      expect(init.headers).toEqual({
        Accept: 'application/vnd.github+json',
        'User-Agent': 'OttoTester',
        'X-GitHub-Api-Version': '2022-11-28',
      })
      expect(JSON.stringify(init)).not.toContain('v1.1.10')
      expect(init.body).toBeUndefined()
    } finally {
      if (saved === undefined) delete process.env.BUILD_VERSION
      else process.env.BUILD_VERSION = saved
    }
  })

  it('follows the pages, so the highest release behind newer prereleases is still found', async () => {
    const page2 = 'https://api.github.com/repositories/1/releases?per_page=100&page=2'
    const prereleases = Array.from({ length: 100 }, (_, i) => ({ tag_name: `v2.0.0-rc.${i}`, prerelease: true }))
    const fetchImpl = vi.fn(async (url: string) =>
      url === page2
        ? new Response(JSON.stringify([{ tag_name: 'v1.4.0' }, { tag_name: 'v1.3.0' }]), { status: 200 })
        : new Response(JSON.stringify(prereleases), {
            status: 200,
            headers: { link: `<${page2}>; rel="next", <${page2}>; rel="last"` },
          }),
    ) as unknown as typeof fetch
    const result = await fetchLatestRelease('o/r', { fetchImpl })
    expect(result.kind === 'found' && result.release.version).toBe('v1.4.0')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('stops after the page limit, and a failed later page fails the read', async () => {
    const endless = vi.fn(async () =>
      new Response(JSON.stringify([{ tag_name: 'v1.0.0' }]), {
        status: 200,
        headers: { link: '<https://api.github.com/next>; rel="next"' },
      }),
    ) as unknown as typeof fetch
    expect((await fetchLatestRelease('o/r', { fetchImpl: endless })).kind).toBe('found')
    expect(endless).toHaveBeenCalledTimes(RELEASE_LIST_MAX_PAGES)

    let calls = 0
    const brokenSecondPage = vi.fn(async () =>
      ++calls === 1
        ? new Response(JSON.stringify([{ tag_name: 'v1.0.0' }]), {
            status: 200,
            headers: { link: '<https://api.github.com/next>; rel="next"' },
          })
        : new Response('{}', { status: 502 }),
    ) as unknown as typeof fetch
    expect(await fetchLatestRelease('o/r', { fetchImpl: brokenSecondPage })).toEqual({
      kind: 'failed',
      reason: 'GitHub answered with an error (502).',
    })
  })

  it('says none when GitHub lists no published release', async () => {
    expect(await fetchLatestRelease('o/r', { fetchImpl: answer([]) })).toEqual({ kind: 'none' })
  })

  it('reports an error answer', async () => {
    expect(await fetchLatestRelease('o/r', { fetchImpl: answer({ message: 'Not Found' }, 404) })).toEqual({
      kind: 'failed',
      reason: 'GitHub answered with an error (404).',
    })
  })

  it('reports an answer that is not a list', async () => {
    const result = await fetchLatestRelease('o/r', { fetchImpl: answer({ message: 'rate limited' }) })
    expect(result.kind).toBe('failed')
  })

  it('gives up when GitHub does not answer in time', async () => {
    const hang = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason))
        }),
    ) as unknown as typeof fetch
    const result = await fetchLatestRelease('o/r', { fetchImpl: hang, timeoutMs: 20 })
    expect(result.kind).toBe('failed')
    expect(result.kind === 'failed' && result.reason).toMatch(/^GitHub didn't answer within/)
    // The real wait, which the panel's message quotes.
    expect(RELEASE_LIST_TIMEOUT_MS).toBe(10_000)
  })

  it('reports a network failure', async () => {
    const down = vi.fn(async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    expect(await fetchLatestRelease('o/r', { fetchImpl: down })).toEqual({
      kind: 'failed',
      reason: "Couldn't reach GitHub (fetch failed).",
    })
  })
})
