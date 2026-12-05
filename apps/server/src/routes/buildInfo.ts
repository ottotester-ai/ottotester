/**
 * GET /api/build-info — public, unauthenticated.
 *
 * Returns the version, commit SHA, build number, build timestamp,
 * deploy timestamp, and change list for the running server image.
 * Operators triaging a bug report read this to confirm which build is
 * live, when it landed, and what's in it without grepping CI logs.
 *
 * Sources, with fallbacks:
 *   version    — process.env.BUILD_VERSION || `git describe --tags
 *                --dirty` || apps/server/package.json
 *   commit     — process.env.BUILD_GIT_SHA || 'local'
 *   build      — process.env.BUILD_NUMBER || `git rev-list --count` || 0
 *   builtAt    — process.env.BUILD_TIMESTAMP || process-start ISO
 *   deployedAt — process.env.DEPLOYED_AT || process-start ISO
 *   changes    — process.env.BUILD_CHANGES (JSON) || `git log <last
 *                tag>..HEAD` parsed locally || empty change list
 *
 * `version` is `git describe --tags --dirty` of the built commit
 * — `v0.4.0` on a release-tagged commit, `v0.4.0-7-g<sha>`
 * seven commits past it. CI bakes it into the image ENV; locally the
 * route recomputes it from the working tree, and only on a `.git`-less
 * tree falls through to apps/server/package.json's (vestigial)
 * `version`. `build` is the total commit count of the built ref
 * — a property of the commit, so localhost / dev / prod all derive the
 * same monotonic, directly-comparable number. `builtAt` is frozen with
 * the image; `deployedAt` is written to `.env.deploy` at SSM rollout
 * time so it varies per environment even when two envs run the same
 * image. Both fall back to process-start so local `pnpm dev` always
 * renders something coherent. `changes` is the auto-generated release
 * notes — CI / the dev-stack wrapper bake the
 * JSON-stringified list into BUILD_CHANGES; locally the route
 * recomputes it from the working tree's commit log.
 */
import { Router } from 'express'
import { readFileSync } from 'node:fs'
import { execSync, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const PROCESS_START_ISO = new Date().toISOString()

// The git executable for the no-shell `execFileSync` calls in
// resolveChanges — `git.exe` on Windows (no PATHEXT resolution without
// a shell). resolveVersion / readBuildNumber run fixed git commands
// with no interpolated input, so they keep the simpler execSync.
const GIT = process.platform === 'win32' ? 'git.exe' : 'git'

function readPackageVersion(): string {
  // Resolve apps/server/package.json relative to this source file so
  // both the bundled (dist/) and source (tsx watch src/) layouts
  // find it. The bundled path is apps/server/dist/index.js; the
  // source path is apps/server/src/routes/buildInfo.ts. Walk up
  // until package.json is hit.
  try {
    const here = path.dirname(fileURLToPath(import.meta.url))
    let dir = here
    for (let i = 0; i < 6; i++) {
      try {
        const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'))
        if (pkg && typeof pkg.version === 'string') return pkg.version
      } catch {
        // not here; walk up
      }
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  } catch {
    // fall through
  }
  return 'dev'
}

function resolveVersion(): string {
  // In CI the deploy workflow bakes BUILD_VERSION into the image's ENV
  // (`git describe --tags --dirty` of the built commit). For local
  // `pnpm dev` it's unset, so compute it on the spot from the working
  // tree's git history — mirrors how readBuildNumber falls back to
  // `git rev-list --count`. Only if git is unavailable (no .git, e.g.
  // a source tarball) fall through to the package.json version, which
  // is vestigial now that the version comes from git, but keeps the
  // field non-empty.
  const fromEnv = process.env.BUILD_VERSION?.trim()
  if (fromEnv) return fromEnv
  try {
    const out = execSync('git describe --tags --dirty', {
      cwd: path.dirname(fileURLToPath(import.meta.url)),
      encoding: 'utf8',
    }).trim()
    if (out) return out
  } catch {
    // git unavailable — fall through to the package version
  }
  return readPackageVersion()
}

// Resolved once at module load — the env var is fixed for the process
// lifetime and git history doesn't shift mid-run, so there's no reason
// to shell out to git on every request. Mirrors BUILD_NUMBER below.
const BUILD_VERSION = resolveVersion()

/** The version this server runs, as the build info shows it. An export
 * names it in its `export.json`. */
export function ottotesterVersion(): string {
  return BUILD_VERSION
}

/** Parse a build-number string — a non-negative integer ONLY (the
 * value is a git commit count). Returns null for anything else so the
 * caller falls through. The digits-only test rejects trailing garbage
 * ("501abc") and negatives, both of which `parseInt` would otherwise
 * silently coerce into a "valid"-looking number. */
function parseBuildNumber(raw: string | undefined): number | null {
  const trimmed = raw?.trim()
  if (trimmed && /^\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10)
  return null
}

function readBuildNumber(): number {
  // In CI the deploy workflow bakes BUILD_NUMBER into the image's ENV
  // (computed via `git rev-list --count` against a full-history
  // checkout). For local `pnpm dev` it's unset, so compute it on the
  // spot from the working tree's git history — mirrors how the route
  // already falls back for BUILD_VERSION. If git is unavailable (no
  // .git, e.g. a source tarball) fall back to 0.
  const fromEnv = parseBuildNumber(process.env.BUILD_NUMBER)
  if (fromEnv !== null) return fromEnv
  try {
    const out = execSync('git rev-list --count HEAD', {
      cwd: path.dirname(fileURLToPath(import.meta.url)),
      encoding: 'utf8',
    })
    const fromGit = parseBuildNumber(out)
    if (fromGit !== null) return fromGit
  } catch {
    // git unavailable — fall through to 0
  }
  return 0
}

// Resolved once at module load — the env var is fixed for the process
// lifetime and git history doesn't shift mid-run, so there's no reason
// to shell out to git on every request. Mirrors PACKAGE_VERSION above.
const BUILD_NUMBER = readBuildNumber()

/**
 * The auto-generated change list — "what's in this build since the last
 * release". `since` is the last release tag the list is
 * diffed against (empty when no tag is reachable); each group holds the
 * human-readable commit subjects with their `type(scope):` prefix
 * stripped; `overflow` counts entries past the cap.
 */
type ChangeList = {
  since: string
  groups: { new: string[]; fixed: string[]; other: string[] }
  overflow: number
}

/** Total entries surfaced before overflow kicks in. Mirrors
 * CHANGES_CAP in scripts/build-metadata.mjs — the two compute paths
 * (CI / dev-wrapper bake BUILD_CHANGES; this route's local fallback)
 * must cap identically so localhost and a baked build agree. Exported
 * for the unit test. */
export const CHANGES_CAP = 25

const EMPTY_CHANGES: ChangeList = {
  since: '',
  groups: { new: [], fixed: [], other: [] },
  overflow: 0,
}

/**
 * Parse conventional-commit subject lines into the grouped, capped
 * change list. Mirrors parseChangeList() in scripts/build-metadata.mjs
 * — the route can't import that `.mjs` (it lives outside the server's
 * tsconfig rootDir and the bundle), so the logic is duplicated here,
 * the same way resolveVersion / readBuildNumber already duplicate the
 * git-describe / rev-list fallbacks. Both copies are unit-tested.
 *
 *   feat            -> new
 *   fix             -> fixed
 *   everything else -> other  (docs / chore / refactor / test / …)
 *
 * The `type(scope):` prefix is dropped from the displayed entry; a
 * trailing `(#NNN)` is kept. Entries past CHANGES_CAP go to `overflow`.
 *
 * Exported for the unit test.
 */
export function parseChangeSubjects(subjects: string[]): Omit<ChangeList, 'since'> {
  const groups: ChangeList['groups'] = { new: [], fixed: [], other: [] }
  let kept = 0
  let overflow = 0
  const PREFIX = /^([a-zA-Z]+)(?:\([^)]*\))?!?:\s+(.+)$/

  for (const raw of subjects) {
    const subject = (raw || '').trim()
    if (!subject) continue
    const match = PREFIX.exec(subject)
    const type = match ? match[1].toLowerCase() : null
    const entry = match ? match[2].trim() : subject
    if (kept >= CHANGES_CAP) {
      overflow += 1
      continue
    }
    if (type === 'feat') groups.new.push(entry)
    else if (type === 'fix') groups.fixed.push(entry)
    else groups.other.push(entry)
    kept += 1
  }
  return { groups, overflow }
}

/** Validate a value parsed from BUILD_CHANGES is shaped like a
 * ChangeList — a malformed env value must not bake garbage into the
 * /api/build-info payload. Returns the value narrowed, or null. */
function asChangeList(value: unknown): ChangeList | null {
  if (!value || typeof value !== 'object') return null
  const v = value as Record<string, unknown>
  const g = v.groups as Record<string, unknown> | undefined
  const isStrArr = (x: unknown): x is string[] =>
    Array.isArray(x) && x.every((s) => typeof s === 'string')
  if (
    typeof v.since === 'string' &&
    typeof v.overflow === 'number' &&
    Number.isInteger(v.overflow) &&
    v.overflow >= 0 &&
    g &&
    typeof g === 'object' &&
    isStrArr(g.new) &&
    isStrArr(g.fixed) &&
    isStrArr(g.other)
  ) {
    return {
      since: v.since,
      groups: { new: g.new, fixed: g.fixed, other: g.other },
      overflow: v.overflow,
    }
  }
  return null
}

function resolveChanges(): ChangeList {
  // In CI the deploy workflow / the dev-stack wrapper bake the
  // JSON-stringified change list into BUILD_CHANGES. Parse it, guarded
  // — a malformed value falls through rather than throwing.
  const fromEnv = process.env.BUILD_CHANGES?.trim()
  if (fromEnv) {
    try {
      const parsed = asChangeList(JSON.parse(fromEnv))
      if (parsed) return parsed
    } catch {
      // malformed JSON — fall through to the git compute
    }
  }
  // For local `pnpm dev` BUILD_CHANGES is unset — recompute from the
  // working tree's commit log (mirrors resolveVersion's git fallback).
  try {
    const cwd = path.dirname(fileURLToPath(import.meta.url))
    // execFileSync with an args array — no shell — so `lastTag`,
    // interpolated into the `<tag>..HEAD` range below, can never be
    // shell-parsed.
    const lastTag = execFileSync(GIT, ['describe', '--tags', '--abbrev=0'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (!lastTag) return EMPTY_CHANGES
    const out = execFileSync(
      GIT,
      ['log', `${lastTag}..HEAD`, '--pretty=format:%s', '--no-merges'],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    )
    const subjects = out ? out.split('\n') : []
    return { since: lastTag, ...parseChangeSubjects(subjects) }
  } catch {
    // git unavailable (a .git-less tree) — no change list.
    return EMPTY_CHANGES
  }
}

// Resolved once at module load — mirrors BUILD_VERSION / BUILD_NUMBER.
const BUILD_CHANGES = resolveChanges()

const router = Router()

router.get('/', (_req, res) => {
  res.json({
    version: BUILD_VERSION,
    commit: process.env.BUILD_GIT_SHA || 'local',
    build: BUILD_NUMBER,
    builtAt: process.env.BUILD_TIMESTAMP || PROCESS_START_ISO,
    deployedAt: process.env.DEPLOYED_AT || PROCESS_START_ISO,
    changes: BUILD_CHANGES,
  })
})

export default router
