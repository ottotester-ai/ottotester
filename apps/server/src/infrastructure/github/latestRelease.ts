/**
 * Reads the newest published OttoTester release from a public GitHub
 * repository, without signing in.
 *
 * Separate from `githubApiClient.ts` on purpose. That client signs every
 * request as this install's GitHub App, which a read of a public list does
 * not need and most installs do not have. This is one plain request.
 *
 * The request carries nothing about the install: no version, no id, no
 * key. GitHub asks every caller to name itself, so the user agent says
 * "OttoTester" and nothing more.
 *
 * "Newest" is the highest exact version number (`vX.Y.Z`) among published
 * releases. Drafts and prereleases are left out. GitHub's own "latest"
 * flag is not used, because it follows publish order and the person
 * publishing can move it. Version order matches the image's `latest` tag
 * and what `./ottotester update` installs.
 */
import { compareReleases, parseRelease } from '@server/db/releaseVersion.js'

/** How long to wait for GitHub before giving up, across every page. */
export const RELEASE_LIST_TIMEOUT_MS = 10_000

/** GitHub lists releases newest-created first, 100 to a page, so the
 * highest version can sit on a later page behind newer prereleases. The
 * reader follows the pages up to this many (1,000 releases), all inside
 * the one time limit. */
export const RELEASE_LIST_MAX_PAGES = 10

export interface PublishedRelease {
  /** Exactly `vX.Y.Z`. */
  version: string
  /** When GitHub says it was published, or null when it does not say. */
  publishedAt: Date | null
}

export type LatestReleaseResult =
  | { kind: 'found'; release: PublishedRelease }
  /** GitHub answered, and no published exact release is listed. */
  | { kind: 'none' }
  /** GitHub did not answer usefully. `reason` is a plain sentence an
   * admin reads on the Global Admin page. */
  | { kind: 'failed'; reason: string }

interface GitHubReleaseEntry {
  tag_name?: unknown
  draft?: unknown
  prerelease?: unknown
  published_at?: unknown
}

/** Picks the newest exact release from GitHub's release list. Exported for
 * tests; the order of `entries` does not matter. */
export function newestRelease(entries: readonly GitHubReleaseEntry[]): PublishedRelease | null {
  let newest: PublishedRelease | null = null
  for (const entry of entries) {
    if (entry.draft === true || entry.prerelease === true) continue
    const version = parseRelease(typeof entry.tag_name === 'string' ? entry.tag_name : null)
    if (!version) continue
    if (newest && compareReleases(version, newest.version) <= 0) continue
    const published = typeof entry.published_at === 'string' ? new Date(entry.published_at) : null
    newest = {
      version,
      publishedAt: published && !Number.isNaN(published.getTime()) ? published : null,
    }
  }
  return newest
}

/** The `rel="next"` address from a GitHub `Link` header, or null. */
function nextPage(link: string | null): string | null {
  if (!link) return null
  for (const part of link.split(',')) {
    const m = /<([^>]+)>\s*;\s*rel="next"/.exec(part)
    if (m) return m[1]!
  }
  return null
}

/**
 * Lists the releases of `repository` (`owner/name`), following GitHub's
 * pages, and returns the newest. Never throws: every failure comes back as
 * `{ kind: 'failed' }` with a reason in plain words, and a failure on any
 * page fails the whole read rather than settling for a partial list.
 * `signal` lets a caller stop it sooner than the timeout.
 */
export async function fetchLatestRelease(
  repository: string,
  opts: { signal?: AbortSignal; timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<LatestReleaseResult> {
  const timeoutMs = opts.timeoutMs ?? RELEASE_LIST_TIMEOUT_MS
  const timeout = AbortSignal.timeout(timeoutMs)
  const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout
  const doFetch = opts.fetchImpl ?? fetch

  const tooSlow = (): LatestReleaseResult => ({
    kind: 'failed',
    reason: `GitHub didn't answer within ${Math.round(timeoutMs / 1000)} seconds.`,
  })

  const entries: GitHubReleaseEntry[] = []
  let url: string | null = `https://api.github.com/repos/${repository}/releases?per_page=100`
  for (let page = 0; url && page < RELEASE_LIST_MAX_PAGES; page++) {
    let res: Response
    try {
      res = await doFetch(url, {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'OttoTester',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        signal,
      })
    } catch (err) {
      if (timeout.aborted) return tooSlow()
      return { kind: 'failed', reason: `Couldn't reach GitHub (${err instanceof Error ? err.message : String(err)}).` }
    }

    if (!res.ok) {
      return { kind: 'failed', reason: `GitHub answered with an error (${res.status}).` }
    }

    let body: unknown
    try {
      body = await res.json()
    } catch {
      if (timeout.aborted) return tooSlow()
      return { kind: 'failed', reason: "GitHub's answer couldn't be read." }
    }
    if (!Array.isArray(body)) {
      return { kind: 'failed', reason: "GitHub's answer wasn't a list of releases." }
    }
    entries.push(...(body as GitHubReleaseEntry[]))
    url = nextPage(res.headers.get('link'))
  }

  const release = newestRelease(entries)
  return release ? { kind: 'found', release } : { kind: 'none' }
}
