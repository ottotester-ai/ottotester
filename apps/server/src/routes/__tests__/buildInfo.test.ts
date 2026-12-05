/**
 * /api/build-info — covers the main contract plus the
 * `deployedAt` field, the `build` (commit-count) field, the
 * git-describe version source, and the `changes`
 * (auto-generated release notes) field:
 *   - returns build-time-injected values when env vars are set
 *   - returns sensible defaults (commit='local', process-start ISO for
 *     builtAt and deployedAt) when env is empty
 *   - `version` is BUILD_VERSION when set, otherwise `git describe
 *     --tags --dirty` of the local checkout, falling through to the
 *     package.json version only on a `.git`-less tree
 *   - `build` is BUILD_NUMBER when set, otherwise a non-negative
 *     integer computed from local git history (0 if git is absent)
 *   - `changes` is the parsed BUILD_CHANGES JSON when set, otherwise a
 *     change list computed from local git history (empty if absent)
 *
 * Also unit-tests parseChangeSubjects — the conventional-commit
 * parse/group/cap logic the route uses for its local change-list
 * fallback (a bundle-side mirror of parseChangeList in
 * scripts/build-metadata.mjs).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import express, { type Express } from 'express'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { parseChangeSubjects, CHANGES_CAP } from '@server/routes/buildInfo.js'

const ENV_KEYS = [
  'BUILD_VERSION',
  'BUILD_GIT_SHA',
  'BUILD_TIMESTAMP',
  'BUILD_NUMBER',
  'BUILD_CHANGES',
  'DEPLOYED_AT',
] as const
type EnvKey = (typeof ENV_KEYS)[number]

const savedEnv: Partial<Record<EnvKey, string | undefined>> = {}

beforeEach(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k]
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  vi.resetModules()
})

async function startServerWith(env: Partial<Record<EnvKey, string>>): Promise<{
  url: string
  close: () => Promise<void>
}> {
  for (const k of ENV_KEYS) delete process.env[k]
  for (const [k, v] of Object.entries(env)) process.env[k as EnvKey] = v

  // resetModules() in afterEach ensures the buildInfo module is
  // re-evaluated on each import so its cached PROCESS_START_ISO and
  // PACKAGE_VERSION reflect the current scenario's env.
  vi.resetModules()
  const mod = (await import('@server/routes/buildInfo.js')) as { default: express.Router }
  const app: Express = express()
  app.use('/api/build-info', mod.default)

  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}/api/build-info`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  }
}

describe('GET /api/build-info', () => {
  it('returns env-injected version, commit, build, builtAt, deployedAt, changes when set', async () => {
    // BUILD_VERSION is `git describe --tags --dirty` of the built
    // commit — here, seven commits past the v0.4.0 tag.
    // BUILD_CHANGES is the JSON-stringified change list CI / the
    // dev-stack wrapper bake in.
    const changes = {
      since: 'v0.4.0',
      groups: { new: ['shiny feature (#1)'], fixed: ['a bug (#2)'], other: [] },
      overflow: 0,
    }
    const { url, close } = await startServerWith({
      BUILD_VERSION: 'v0.4.0-7-gabc1234',
      BUILD_GIT_SHA: 'abc1234',
      BUILD_NUMBER: '501',
      BUILD_TIMESTAMP: '2026-05-02T14:30:00Z',
      DEPLOYED_AT: '2026-05-02T16:02:00Z',
      BUILD_CHANGES: JSON.stringify(changes),
    })
    try {
      const res = await fetch(url)
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body).toEqual({
        version: 'v0.4.0-7-gabc1234',
        commit: 'abc1234',
        build: 501,
        builtAt: '2026-05-02T14:30:00Z',
        deployedAt: '2026-05-02T16:02:00Z',
        changes,
      })
    } finally {
      await close()
    }
  })

  it('falls back to a git-derived change list when BUILD_CHANGES is unset', async () => {
    // No BUILD_CHANGES — the route recomputes the change list from the
    // local working tree's commit log (mirrors the version / build
    // fallbacks). In this repo that's a well-formed change list; on a
    // `.git`-less tree it's the empty list. Either way the shape holds.
    const { url, close } = await startServerWith({})
    try {
      const body = (await (await fetch(url)).json()) as {
        changes: {
          since: string
          groups: { new: string[]; fixed: string[]; other: string[] }
          overflow: number
        }
      }
      expect(typeof body.changes).toBe('object')
      expect(typeof body.changes.since).toBe('string')
      expect(Array.isArray(body.changes.groups.new)).toBe(true)
      expect(Array.isArray(body.changes.groups.fixed)).toBe(true)
      expect(Array.isArray(body.changes.groups.other)).toBe(true)
      expect(Number.isInteger(body.changes.overflow)).toBe(true)
      expect(body.changes.overflow).toBeGreaterThanOrEqual(0)
    } finally {
      await close()
    }
  })

  it('falls back to the git-derived change list when BUILD_CHANGES is malformed JSON', async () => {
    // A non-JSON value must not throw — the route swallows the parse
    // error and recomputes from git, yielding a well-formed list.
    const { url, close } = await startServerWith({ BUILD_CHANGES: 'not json{' })
    try {
      const body = (await (await fetch(url)).json()) as {
        changes: { groups: { new: string[] } }
      }
      expect(Array.isArray(body.changes.groups.new)).toBe(true)
    } finally {
      await close()
    }
  })

  it('parses BUILD_NUMBER as an integer', async () => {
    // The env var is a string; the payload field must be numeric so
    // callers can compare build numbers across environments directly.
    const { url, close } = await startServerWith({ BUILD_NUMBER: '742' })
    try {
      const body = (await (await fetch(url)).json()) as { build: number }
      expect(body.build).toBe(742)
      expect(typeof body.build).toBe('number')
    } finally {
      await close()
    }
  })

  it('rejects a malformed BUILD_NUMBER and falls back to the git-derived count', async () => {
    // A negative value (or trailing garbage) is not a commit count.
    // `parseInt` would silently coerce '-5' to -5; the strict parse
    // rejects it and falls through to `git rev-list --count`, which is
    // always a non-negative integer.
    const { url, close } = await startServerWith({ BUILD_NUMBER: '-5' })
    try {
      const body = (await (await fetch(url)).json()) as { build: number }
      expect(body.build).toBeGreaterThanOrEqual(0)
      expect(Number.isInteger(body.build)).toBe(true)
    } finally {
      await close()
    }
  })

  it('falls back to a git-derived version, commit=local, process-start ISO for both timestamps, and a git-derived build number when env is empty', async () => {
    const { url, close } = await startServerWith({})
    try {
      const res = await fetch(url)
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        version: string
        commit: string
        build: number
        builtAt: string
        deployedAt: string
      }
      expect(body.commit).toBe('local')
      // With BUILD_VERSION unset the route computes `git describe --tags
      // --dirty` against the local checkout. In this repo that's
      // a non-empty string (a tag, or `<tag>-<n>-g<sha>`); on a
      // `.git`-less tree it falls through to the package.json version.
      // Either way it's a non-empty string that isn't the commit
      // sentinel — don't pin a literal since both the tag and the
      // commit count move over time.
      expect(typeof body.version).toBe('string')
      expect(body.version.length).toBeGreaterThan(0)
      expect(body.version).not.toBe('local')
      // With BUILD_NUMBER unset the route computes `git rev-list --count`
      // against the local checkout. In this repo that's a positive
      // integer; on a .git-less source tree it falls back to 0. Either
      // way it's a non-negative integer — don't pin a literal since the
      // commit count grows over time.
      expect(typeof body.build).toBe('number')
      expect(Number.isInteger(body.build)).toBe(true)
      expect(body.build).toBeGreaterThanOrEqual(0)
      // Both timestamps are valid ISO 8601 strings from this run, and
      // when DEPLOYED_AT is unset they share the cached process-start
      // value (locally there's no separate "deploy" event).
      expect(Number.isNaN(new Date(body.builtAt).getTime())).toBe(false)
      expect(Number.isNaN(new Date(body.deployedAt).getTime())).toBe(false)
      expect(body.deployedAt).toBe(body.builtAt)
    } finally {
      await close()
    }
  })

  it('uses DEPLOYED_AT independent of BUILD_TIMESTAMP — same image deployed at a later moment shows the new deploy time', async () => {
    // Models the production case: the image was built once at workflow
    // build time, then SSM rollout writes DEPLOYED_AT at the moment the
    // EC2 box restarts the service. Two envs running the same image
    // would have identical builtAt but different deployedAt.
    const { url, close } = await startServerWith({
      BUILD_VERSION: 'v0.4.0-7-gabc1234',
      BUILD_TIMESTAMP: '2026-05-02T14:30:00Z',
      DEPLOYED_AT: '2026-05-08T09:15:00Z',
    })
    try {
      const body = (await (await fetch(url)).json()) as { builtAt: string; deployedAt: string }
      expect(body.builtAt).toBe('2026-05-02T14:30:00Z')
      expect(body.deployedAt).toBe('2026-05-08T09:15:00Z')
    } finally {
      await close()
    }
  })
})

describe('parseChangeSubjects — conventional-commit parse / group / cap', () => {
  it('buckets feat -> new, fix -> fixed, everything else -> other', () => {
    const result = parseChangeSubjects([
      'feat(#1): healer-stage auditor (#2)',
      'fix(#3): real TokenTracker in mocks (#4)',
      'docs(infra): correct stale README (#5)',
      'chore(deps): bump vite (#6)',
      'refactor(pipeline): extract phase runner (#7)',
      'test(#9): pipeline-ordering test (#8)',
    ])
    expect(result.groups.new).toEqual(['healer-stage auditor (#2)'])
    expect(result.groups.fixed).toEqual(['real TokenTracker in mocks (#4)'])
    expect(result.groups.other).toEqual([
      'correct stale README (#5)',
      'bump vite (#6)',
      'extract phase runner (#7)',
      'pipeline-ordering test (#8)',
    ])
    expect(result.overflow).toBe(0)
  })

  it('drops the type(scope): prefix but keeps a trailing (#NNN)', () => {
    const result = parseChangeSubjects(['feat(#1): a brand-new thing (#1)'])
    expect(result.groups.new).toEqual(['a brand-new thing (#1)'])
  })

  it('handles a scopeless prefix and a breaking-change "!" marker', () => {
    const result = parseChangeSubjects([
      'feat: scopeless feature',
      'fix!: breaking fix',
      'feat(api)!: breaking feature',
    ])
    expect(result.groups.new).toEqual(['scopeless feature', 'breaking feature'])
    expect(result.groups.fixed).toEqual(['breaking fix'])
  })

  it('surfaces a subject with no recognizable prefix verbatim in other', () => {
    const result = parseChangeSubjects(['Merge pull request #5 from foo/bar'])
    expect(result.groups.other).toEqual(['Merge pull request #5 from foo/bar'])
  })

  it('skips blank / whitespace-only subjects', () => {
    const result = parseChangeSubjects(['', '   ', 'feat: real one'])
    expect(result.groups.new).toEqual(['real one'])
    const total =
      result.groups.new.length +
      result.groups.fixed.length +
      result.groups.other.length
    expect(total).toBe(1)
  })

  it('caps the total at CHANGES_CAP and counts the rest in overflow', () => {
    // CHANGES_CAP + 5 commits, all feat — only the first CHANGES_CAP
    // are kept (log order, newest first), the rest go to overflow.
    const subjects = Array.from(
      { length: CHANGES_CAP + 5 },
      (_, i) => `feat: change number ${i}`,
    )
    const result = parseChangeSubjects(subjects)
    expect(result.groups.new).toHaveLength(CHANGES_CAP)
    expect(result.overflow).toBe(5)
    // The kept entries are the first CHANGES_CAP in input order.
    expect(result.groups.new[0]).toBe('change number 0')
    expect(result.groups.new[CHANGES_CAP - 1]).toBe(
      `change number ${CHANGES_CAP - 1}`,
    )
  })

  it('returns empty groups and zero overflow for an empty input', () => {
    const result = parseChangeSubjects([])
    expect(result.groups).toEqual({ new: [], fixed: [], other: [] })
    expect(result.overflow).toBe(0)
  })
})
