#!/usr/bin/env node
/**
 * The release notes: one docs page, newest release first, one section
 * per release. This script drafts a section, checks a release has one,
 * and prints a release's summary for its GitHub release.
 *
 *   node scripts/release-notes.mjs draft <vX.Y.Z>
 *   node scripts/release-notes.mjs check <tag>
 *   node scripts/release-notes.mjs summary <vX.Y.Z>
 *
 * **draft** adds a section for the version at the top of the page, built
 * from the commits since the release before it: the newest release tag
 * to the current commit for a release not tagged yet, or the tag before
 * it to the tag for one that is. A commit naming an issue in its scope
 * (`feat(#7): …`) is listed by that issue's title, read with `gh`,
 * because issue titles are written for a reader outside the repo and
 * commit titles are not. The commit's type decides where a line goes,
 * by the same rule as the build's change list (`classifyCommit`).
 * Dependency bumps and the daily sync are left out. The section names
 * no issue or pull request; the terminal lists them for whoever edits.
 *
 * A draft is a starting point. Its summary is a placeholder, and
 * **check** refuses a release whose summary still is one, so an unedited
 * draft can't ship.
 *
 * **check** is what both release workflows run before they make or build
 * a tag. A prerelease (`v1.2.0-rc.1`) or anything that is not exactly
 * `vX.Y.Z` passes without a section: only exact releases are published
 * to customers.
 *
 * Node built-ins, git and gh only, like the other release scripts. The
 * server reads releases the same way (`parseRelease`, `compareReleases`
 * in `db/versionGuard.ts`), but a script run by a workflow before any
 * install can't import the server, so the two small readers below stand
 * on their own.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { classifyCommit } from './build-metadata.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** The page the notes live on. */
export const NOTES_PAGE = join(ROOT, 'apps', 'docs', 'src', 'content', 'docs', 'release-notes.mdx')

/** Where a new section goes: the line just after this marker. */
export const NEWEST_MARKER = '{/* Newest release first. New sections go below this line. */}'

/** The summary a draft starts with. A release whose summary is still
 * this is refused. */
export const PLACEHOLDER_SUMMARY = 'Write one sentence on what this release gives a customer.'

const EXACT_RELEASE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

/** Whether a tag is an exact release, `vX.Y.Z`. */
export function isExactRelease(tag) {
  return EXACT_RELEASE.test(tag ?? '')
}

/** Compare two exact releases by number: negative, zero or positive. */
export function compareVersions(a, b) {
  const pa = a.slice(1).split('.').map(Number)
  const pb = b.slice(1).split('.').map(Number)
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i]
  return 0
}

const HEADING = /^## (v\d+\.\d+\.\d+)\b/

/**
 * One release's section of the page: from its `## vX.Y.Z` heading to the
 * line before the next second-level heading or release anchor, so the
 * page's closing part never counts as the oldest release's. Undefined
 * when the page has none.
 */
export function sectionFor(page, tag) {
  const lines = page.split(/\r?\n/)
  const start = lines.findIndex((l) => HEADING.exec(l)?.[1] === tag)
  if (start === -1) return undefined
  let end = start + 1
  while (end < lines.length && !lines[end].startsWith('## ') && !lines[end].startsWith('<a id="v')) end++
  return lines.slice(start, end).join('\n').trim()
}

/** A section's summary: its first paragraph after the heading, joined
 * onto one line. */
export function summaryOf(section) {
  const paragraphs = section
    .split(/\r?\n/)
    .slice(1)
    .join('\n')
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
  const first = paragraphs[0]
  if (!first || first.startsWith('#') || first.startsWith('-')) return ''
  return first.replace(/\s*\n\s*/g, ' ')
}

/**
 * Whether a release may ship: `{ ok: true }`, or `{ ok: false, reason }`
 * with the reason in words. Anything not exactly `vX.Y.Z` needs no
 * section.
 */
export function checkRelease(page, tag) {
  if (!isExactRelease(tag)) return { ok: true, reason: `${tag} is not an exact release, so it needs no release notes.` }
  const section = sectionFor(page, tag)
  if (!section) {
    return { ok: false, reason: `The release notes have no section for ${tag}. Run "node scripts/release-notes.mjs draft ${tag}", edit it, and merge it first.` }
  }
  const summary = summaryOf(section)
  if (!summary || summary === PLACEHOLDER_SUMMARY) {
    return { ok: false, reason: `The release notes section for ${tag} has no summary yet. Replace the placeholder with one sentence for customers.` }
  }
  return { ok: true, reason: `The release notes have a section for ${tag}.` }
}

/** Commits a customer never needs to hear about: dependency bumps and
 * the daily sync. */
function isNoise(subject) {
  return /^chore\(deps\)/i.test(subject) || /\[skip ci\]/i.test(subject)
}

/** Issue and pull request numbers, with any brackets they sit in, so a
 * line can name neither. */
function withoutNumbers(text) {
  return text
    .replace(/\s*\((?:[^()]*#\d+[^()]*)\)/g, '')
    .replace(/\s*#\d+\b/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

/**
 * The draft's lines, from commit subjects (newest first) and the titles
 * of the issues they name (`titles`, issue number to title). An issue
 * named by several commits is listed once, in the strongest group a
 * commit gives it: New over Fixed over Other. A commit for one slice of a
 * larger issue (`#7 Slice 2`) is listed by its own title, because the
 * larger issue's title would describe the whole plan, not this slice.
 *
 * Returns the groups and, for the terminal, each line with the numbers it
 * came from.
 */
export function draftChanges(subjects, titles = {}) {
  const rank = { new: 0, fixed: 1, other: 2 }
  const byKey = new Map()
  for (const subject of subjects) {
    if (isNoise(subject)) continue
    const commit = classifyCommit(subject)
    if (!commit) continue
    const issue = /#(\d+)/.exec(commit.scope)?.[1]
    const slice = /slice/i.test(commit.scope)
    const title = issue && !slice ? titles[issue] : undefined
    const text = withoutNumbers(title ?? commit.entry)
    if (!text) continue
    const key = issue && !slice ? `#${issue}` : text.toLowerCase()
    const seen = byKey.get(key)
    if (seen && rank[seen.group] <= rank[commit.group]) {
      if (issue) seen.from.add(`#${issue}`)
      continue
    }
    const from = seen?.from ?? new Set()
    if (issue) from.add(`#${issue}`)
    const pr = /\(#(\d+)\)\s*$/.exec(subject)?.[1]
    if (pr) from.add(`PR #${pr}`)
    byKey.set(key, { group: commit.group, text: text[0].toUpperCase() + text.slice(1), from })
  }
  const groups = { new: [], fixed: [], other: [] }
  const sources = []
  for (const line of byKey.values()) {
    groups[line.group].push(line.text)
    sources.push(`${line.text}  (${[...line.from].join(', ') || 'no issue'})`)
  }
  return { groups, sources }
}

/** A drafted section, with the placeholder summary and a heading dated
 * `date` (a `Date`). Empty groups are left out. */
export function draftSection(version, date, groups) {
  const day = date.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' })
  const parts = [`<a id="${version}"></a>`, '', `## ${version} (${day})`, '', PLACEHOLDER_SUMMARY]
  for (const [key, label] of [['new', 'New'], ['fixed', 'Fixed'], ['other', 'Other']]) {
    if (groups[key].length === 0) continue
    parts.push('', `### ${label}`, '', ...groups[key].map((line) => `- ${mdxText(line)}`))
  }
  return parts.join('\n')
}

/** Text as the docs site reads it. The page is MDX, where `<` and `{`
 * start code, so a title like "Read the `<key>` setting" would stop the
 * docs build. Escaped, they show as typed. */
export function mdxText(text) {
  return text.replace(/[<>{}]/g, (c) => `\\${c}`)
}

/** The page with `section` placed first, just below the marker. Refuses a
 * version the page already has. */
export function insertSection(page, version, section) {
  if (sectionFor(page, version)) throw new Error(`The release notes already have a section for ${version}.`)
  const at = page.indexOf(NEWEST_MARKER)
  if (at === -1) throw new Error('The release notes page has lost its marker line, so there is nowhere to add a section.')
  const after = at + NEWEST_MARKER.length
  return `${page.slice(0, after)}\n\n${section}\n\n${page.slice(after).replace(/^(\r?\n)+/, '')}`
}

// ── git and gh ────────────────────────────────────────────────────────

function run(cmd, args) {
  return execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

const GIT = process.platform === 'win32' ? 'git.exe' : 'git'
const GH = process.platform === 'win32' ? 'gh.exe' : 'gh'

/** Every exact release tag, oldest first by number. */
function releaseTags() {
  return run(GIT, ['tag', '--list', 'v*']).split('\n').filter(isExactRelease).sort(compareVersions)
}

/** The commits a release contains, as a git range. */
function rangeFor(version) {
  const tags = releaseTags()
  if (tags.includes(version)) {
    const before = tags.filter((t) => compareVersions(t, version) < 0).pop()
    // The day the tag was made, which is the day it shipped. The tagged
    // commit can be weeks older.
    const made = run(GIT, ['for-each-ref', '--format=%(creatordate:iso-strict)', `refs/tags/${version}`])
    return { range: before ? `${before}..${version}` : version, date: new Date(made) }
  }
  const newest = tags.pop()
  if (newest && compareVersions(version, newest) <= 0) {
    throw new Error(`${version} is not newer than the newest release, ${newest}, and has no tag of its own.`)
  }
  return { range: newest ? `${newest}..HEAD` : 'HEAD', date: new Date() }
}

/** Issue titles, by number. An issue `gh` can't read is left out, and its
 * line falls back to the commit's own title. */
function issueTitles(subjects) {
  const titles = {}
  const numbers = new Set()
  for (const s of subjects) {
    const commit = classifyCommit(s)
    const n = commit && /#(\d+)/.exec(commit.scope)?.[1]
    if (n) numbers.add(n)
  }
  for (const n of numbers) {
    try {
      titles[n] = run(GH, ['issue', 'view', n, '--json', 'title', '--jq', '.title'])
    } catch {
      // Not an issue (a pull request number), or gh can't reach it.
    }
  }
  return titles
}

function draft(version) {
  if (!isExactRelease(version)) throw new Error(`Release notes are written for exact releases, like v1.2.0. ${version} is not one.`)
  const { range, date } = rangeFor(version)
  const log = run(GIT, ['log', '--no-merges', '--format=%s', range])
  const subjects = log ? log.split('\n') : []
  const { groups, sources } = draftChanges(subjects, issueTitles(subjects))
  const page = readFileSync(NOTES_PAGE, 'utf8')
  writeFileSync(NOTES_PAGE, insertSection(page, version, draftSection(version, date, groups)))
  console.log(`Added a draft section for ${version} from ${subjects.length} commits (${range}).`)
  console.log('Each line, with the issues and pull requests it came from:')
  for (const line of sources) console.log(`  ${line}`)
  console.log(`\nNext: write the summary, cut what a customer doesn't need, and rewrite the rest in plain words.`)
}

function main(argv) {
  const [command, tag] = argv
  if (!['draft', 'check', 'summary'].includes(command) || !tag) {
    console.error('Usage: node scripts/release-notes.mjs draft <vX.Y.Z> | check <tag> | summary <vX.Y.Z>')
    return 2
  }
  if (command === 'draft') {
    draft(tag)
    return 0
  }
  const page = readFileSync(NOTES_PAGE, 'utf8')
  if (command === 'check') {
    const result = checkRelease(page, tag)
    if (result.ok) console.log(result.reason)
    else console.error(`::error::${result.reason}`)
    return result.ok ? 0 : 1
  }
  const result = checkRelease(page, tag)
  if (!result.ok) {
    console.error(`::error::${result.reason}`)
    return 1
  }
  console.log(summaryOf(sectionFor(page, tag) ?? ''))
  return 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exitCode = 1
  }
}
