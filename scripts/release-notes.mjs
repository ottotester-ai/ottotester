#!/usr/bin/env node
/**
 * The release notes: one docs page, newest release first, one section
 * per release. This script drafts a section, checks a release has one,
 * and prints a release's summary for its GitHub release.
 *
 *   node scripts/release-notes.mjs draft <vX.Y.Z>
 *   node scripts/release-notes.mjs check <tag>
 *   node scripts/release-notes.mjs summary <vX.Y.Z>
 *   node scripts/release-notes.mjs notes <vX.Y.Z>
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
 * The draft is built from one exact commit, the release cut: the tag for a
 * tagged release, or the current commit when the draft starts. The section
 * records it in a comment on its last line, so later merges change nothing.
 *
 * The draft also thanks the people outside the team whose work is in the
 * release, in one line: "Thanks to @alice and @bob for their
 * contributions." For each change, that is everyone the contributor
 * agreement check would ask to sign (`whoMustSign`): the person who opened
 * its merged pull request, and every author and co-author of its commits,
 * matched by GitHub account number, so one person counts once. Left out are
 * the accounts in `.github/CODEOWNERS` and the bots and AI tools that check
 * lists. When GitHub can't say who a change's author is, the line keeps the
 * people it knows and the terminal names that change. When GitHub doesn't
 * answer at all, the line is left out, and the terminal says why.
 *
 * A draft is a starting point. Its summary is a placeholder, and
 * **check** refuses a release whose summary still is one, so an unedited
 * draft can't ship.
 *
 * **notes** prints what the GitHub release says: the summary, then the
 * thank-you line when the section has one. Installs read only a release's
 * version from GitHub, never this text.
 *
 * **check** is what both release workflows run before they make or build
 * a tag. When the section records a release cut, it also fails if anything
 * but the notes went in between the cut and the commit being released, so
 * nobody whose change came later ships unthanked. A prerelease (`v1.2.0-rc.1`) or anything that is not exactly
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
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { classifyCommit } from './build-metadata.mjs'
import { AUTHORS_FIELDS, OPENER_FIELDS, authorKind, lists as agreementLists, readCommit, readOpener, whoMustSign } from './check-contributor-agreement.mjs'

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

/** The thank-you line for these usernames, already sorted, or '' for
 * none. */
export function thanksLine(logins) {
  if (logins.length === 0) return ''
  const names = logins.map((login) => `@${login}`)
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
  return `Thanks to ${list} for their contributions.`
}

/** A section's thank-you line, or '' when it has none. */
export function thanksOf(section) {
  return section.split(/\r?\n/).find((line) => line.startsWith('Thanks to ')) ?? ''
}

/** The comment that records a section's release cut. */
export const cutComment = (sha) => `{/* Release cut: ${sha} */}`

/** The release cut a section records, or undefined for one drafted before
 * cuts were recorded. */
export function cutOf(section) {
  return /\{\/\* Release cut: ([0-9a-f]{40}) \*\/\}/.exec(section)?.[1]
}

/**
 * A drafted section, with the placeholder summary and a heading dated
 * `date` (a `Date`). Empty groups are left out. Then the thank-you line,
 * when there is one, and the comment recording the release cut, when given.
 */
export function draftSection(version, date, groups, { thanks = '', cut } = {}) {
  const day = date.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' })
  const parts = [`<a id="${version}"></a>`, '', `## ${version} (${day})`, '', PLACEHOLDER_SUMMARY]
  for (const [key, label] of [['new', 'New'], ['fixed', 'Fixed'], ['other', 'Other']]) {
    if (groups[key].length === 0) continue
    parts.push('', `### ${label}`, '', ...groups[key].map((line) => `- ${mdxText(line)}`))
  }
  if (thanks) parts.push('', mdxText(thanks))
  if (cut) parts.push('', cutComment(cut))
  return parts.join('\n')
}

/**
 * Who to thank for a release, from GitHub's answer about each commit in it.
 *
 * `changes` holds, per commit: its short id, and the changes it belongs to,
 * each as `whoMustSign` reads a pull request (`opener`, `commits`,
 * `commitCount`). A commit with no merged pull request is one change with no
 * opener. `fromPull` marks a change that is a pull request, so one whose
 * opener's account is gone is told apart. `complete` is false when GitHub
 * gave only part of a list.
 *
 * Returns the usernames to thank, each account once, sorted ignoring case,
 * and the short ids of the changes with someone GitHub has no account for,
 * the opener of a pull request included.
 */
export function contributors(changes, { lists, maintainers }) {
  const people = new Map()
  const unknown = new Set()
  for (const commit of changes) {
    for (const change of commit.changes) {
      for (const [account, login] of whoMustSign(change, lists).people) {
        if (!maintainers.has(account) && !people.has(account)) people.set(account, login)
      }
      // A pull request with no opener: GitHub no longer has their account.
      const noOpener = change.fromPull && !change.opener
      const nobody = change.commits.some((c) => c.authors.some((a) => authorKind(a, lists) === 'unknown'))
      if (noOpener || nobody || !change.complete) unknown.add(commit.short)
    }
  }
  const logins = [...people.values()].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))
  return { logins, unknown: [...unknown] }
}

/** Text as the docs site reads it. The page is MDX, where `<` and `{`
 * start code, so a title like "Read the `<key>` setting" would stop the
 * docs build. Escaped, they show as typed. */
export function mdxText(text) {
  return text.replace(/[<>{}]/g, (c) => `\\${c}`)
}

/** Text from the page as it reads outside the docs, with `mdxText`'s
 * escapes taken out. */
export function plainText(text) {
  return text.replace(/\\([<>{}])/g, '$1')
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

const GIT = process.platform === 'win32' ? 'git.exe' : 'git'
const GH = process.platform === 'win32' ? 'gh.exe' : 'gh'

/** How long one question to GitHub may take before the draft gives up on
 * it. */
export const GITHUB_WAIT_MS = 15_000

function runIn(cwd, cmd, args, timeout) {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout }).trim()
}

/** `gh`, run in `cwd`, giving up after `GITHUB_WAIT_MS`. */
const realGh = (cwd) => (args) => runIn(cwd, GH, args, GITHUB_WAIT_MS)

/** Every exact release tag, oldest first by number. */
function releaseTags(git) {
  return git(['tag', '--list', 'v*']).split('\n').filter(isExactRelease).sort(compareVersions)
}

/** The commits a release contains, as a git range ending at its cut: the
 * full id of the commit the release is built from. */
function rangeFor(git, version) {
  const tags = releaseTags(git)
  if (tags.includes(version)) {
    const before = tags.filter((t) => compareVersions(t, version) < 0).pop()
    const cut = git(['rev-parse', `${version}^{commit}`])
    // The day the tag was made, which is the day it shipped. The tagged
    // commit can be weeks older.
    const made = git(['for-each-ref', '--format=%(creatordate:iso-strict)', `refs/tags/${version}`])
    return { range: before ? `${before}..${cut}` : cut, cut, date: new Date(made) }
  }
  const newest = tags.pop()
  if (newest && compareVersions(version, newest) <= 0) {
    throw new Error(`${version} is not newer than the newest release, ${newest}, and has no tag of its own.`)
  }
  const cut = git(['rev-parse', 'HEAD'])
  return { range: newest ? `${newest}..${cut}` : cut, cut, date: new Date() }
}

/** Issue titles, by number. An issue `gh` can't read is left out, and its
 * line falls back to the commit's own title. */
function issueTitles(gh, subjects) {
  const titles = {}
  const numbers = new Set()
  for (const s of subjects) {
    const commit = classifyCommit(s)
    const n = commit && /#(\d+)/.exec(commit.scope)?.[1]
    if (n) numbers.add(n)
  }
  for (const n of numbers) {
    try {
      titles[n] = gh(['issue', 'view', n, '--json', 'title', '--jq', '.title'])
    } catch {
      // Not an issue (a pull request number), or gh can't reach it.
    }
  }
  return titles
}

/** Commits asked about in one question, kept small so GitHub's limit on
 * one answer's size is never reached: 5 commits, each with up to 5 pull
 * requests of 100 commits of 100 authors, is about 250,000 of its 500,000. */
const BATCH = 5

/** One question about several commits: each one's authors, and the merged
 * pull requests it belongs to, with their openers and commits. */
export function commitsQuery(shas) {
  const each = shas.map((sha, i) => {
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`Not a full commit id: ${sha}`)
    return `c${i}:object(oid:"${sha}"){... on Commit{abbreviatedOid ${AUTHORS_FIELDS} associatedPullRequests(first:5){nodes{merged baseRefName ${OPENER_FIELDS}
      commits(first:100){totalCount nodes{commit{abbreviatedOid ${AUTHORS_FIELDS}}}}}}}}`
  })
  return `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${each.join('\n')}}}`
}

/** One commit as `contributors` reads it, from GitHub's answer about it. */
export function readChanges(node) {
  const own = readCommit(node)
  const pulls = node.associatedPullRequests.nodes.filter((pr) => pr.merged && pr.baseRefName === 'main')
  const changes = pulls.length === 0
    ? [{ opener: null, commits: [own], commitCount: 1 }]
    : pulls.map((pr) => {
      const commits = [own, ...pr.commits.nodes.map((n) => readCommit(n.commit))]
      return {
        fromPull: true,
        opener: readOpener(pr.author),
        commits,
        commitCount: pr.commits.totalCount + 1,
      }
    })
  for (const change of changes) {
    change.complete = change.commits.length === change.commitCount && change.commits.every((c) => c.authors.length === c.authorCount)
  }
  return { short: own.short, changes }
}

/** The repository `gh` works on, as `owner/name`. */
function repoOf(gh) {
  const [owner, name] = gh(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']).split('/')
  return { owner, name }
}

/** What GitHub says about each commit, in order. Throws when it doesn't
 * answer. */
function askAboutCommits(gh, shas) {
  const { owner, name } = repoOf(gh)
  const out = []
  for (let i = 0; i < shas.length; i += BATCH) {
    const batch = shas.slice(i, i + BATCH)
    const answer = JSON.parse(gh(['api', 'graphql', '-f', `query=${commitsQuery(batch)}`, '-f', `owner=${owner}`, '-f', `name=${name}`]))
    batch.forEach((sha, j) => {
      const node = answer.data?.repository?.[`c${j}`]
      if (!node) throw new Error(`GitHub had nothing for commit ${sha.slice(0, 7)}.`)
      out.push(readChanges(node))
    })
  }
  return out
}

/** The usernames `.github/CODEOWNERS` names. Teams are left out. */
export function codeOwners(text) {
  const logins = new Set()
  for (const line of text.split('\n')) {
    const bare = line.replace(/#.*/, '').trim()
    for (const word of bare.split(/\s+/).slice(1)) {
      if (/^@[A-Za-z0-9-]+$/.test(word)) logins.add(word.slice(1))
    }
  }
  return [...logins]
}

/** The maintainers' account numbers, from CODEOWNERS. Throws when GitHub
 * doesn't answer. */
function maintainerAccounts(gh, cwd) {
  let text = ''
  try {
    text = readFileSync(join(cwd, '.github', 'CODEOWNERS'), 'utf8')
  } catch {
    // No CODEOWNERS file: no maintainers to leave out.
  }
  return new Set(codeOwners(text).map((login) => Number(gh(['api', `users/${login}`, '--jq', '.id']))))
}

/** Why GitHub gave no answer, in words. */
function whyNoAnswer(err) {
  if (err?.code === 'ETIMEDOUT' || err?.signal === 'SIGTERM') return `GitHub did not answer within ${GITHUB_WAIT_MS / 1000} seconds.`
  const said = String(err?.stderr ?? err?.message ?? err).trim().split('\n')[0]
  return `GitHub did not answer: ${said}`
}

/**
 * Add a draft section for `version` to the notes page. The options are for
 * the tests: the folder to read Git history in, the page to write, and the
 * `gh` to ask GitHub with.
 */
export function draft(version, { cwd = ROOT, notesPage = NOTES_PAGE, gh = realGh(cwd), log = console.log } = {}) {
  if (!isExactRelease(version)) throw new Error(`Release notes are written for exact releases, like v1.2.0. ${version} is not one.`)
  const git = (args) => runIn(cwd, GIT, args)
  const { range, cut, date } = rangeFor(git, version)
  const lines = git(['log', '--no-merges', '--format=%H %s', range])
  const commits = lines ? lines.split('\n').map((l) => ({ sha: l.slice(0, 40), subject: l.slice(41) })) : []
  const subjects = commits.map((c) => c.subject)
  const { groups, sources } = draftChanges(subjects, issueTitles(gh, subjects))

  let thanks = ''
  const notes = []
  try {
    const found = contributors(askAboutCommits(gh, commits.map((c) => c.sha)), { lists: agreementLists(), maintainers: maintainerAccounts(gh, cwd) })
    thanks = thanksLine(found.logins)
    if (found.unknown.length > 0) {
      notes.push(`GitHub has no account for someone in these changes, so the thank-you line may miss them. Add them by hand if they are outside the team: ${found.unknown.join(', ')}`)
    }
  } catch (err) {
    const shorts = commits.map((c) => c.sha.slice(0, 7)).join(', ')
    notes.push(`No thank-you line: ${whyNoAnswer(err)} Check who to thank in these changes by hand: ${shorts || 'none'}`)
  }

  const page = readFileSync(notesPage, 'utf8')
  writeFileSync(notesPage, insertSection(page, version, draftSection(version, date, groups, { thanks, cut })))
  log(`Added a draft section for ${version} from ${commits.length} commits (${range}).`)
  log('Each line, with the issues and pull requests it came from:')
  for (const line of sources) log(`  ${line}`)
  log(thanks ? `\nThe thank-you line: ${thanks}` : '\nNo thank-you line.')
  for (const note of notes) log(note)
  log(`\nNext: write the summary, cut what a customer doesn't need, and rewrite the rest in plain words.`)
}

/** What the GitHub release says: the summary, then the thank-you line when
 * the section has one. */
export function releaseText(page, tag) {
  const section = sectionFor(page, tag) ?? ''
  const thanks = thanksOf(section)
  return [summaryOf(section), ...(thanks ? [plainText(thanks)] : [])].join('\n\n')
}

/**
 * The release check, with the section's cut: `checkRelease`, and then, when
 * the section records a cut, whether anything but the notes page changed
 * between the cut and the commit being released (the tag's, or the current
 * one before the tag is made). The options are for the tests.
 */
export function checkTag(tag, { cwd = ROOT, notesPage = NOTES_PAGE } = {}) {
  const page = readFileSync(notesPage, 'utf8')
  const result = checkRelease(page, tag)
  if (!result.ok || !isExactRelease(tag)) return result
  const cut = cutOf(sectionFor(page, tag))
  if (!cut) return result
  const git = (args) => runIn(cwd, GIT, args)
  let head
  try {
    head = git(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`])
  } catch {
    head = git(['rev-parse', 'HEAD'])
  }
  const short = cut.slice(0, 7)
  const refresh = `Check them for anyone outside the team to thank, update the thank-you line in the ${tag} section, and change its cut comment to ${head}.`
  try {
    git(['merge-base', '--is-ancestor', cut, head])
  } catch {
    return { ok: false, reason: `The release cut recorded in the ${tag} section (${short}) is not in the history of the commit being released, so the changes since it can't be listed. ${refresh}` }
  }
  const notesFile = relative(cwd, notesPage).split('\\').join('/')
  const later = git(['log', '--no-merges', '--format=%H', `${cut}..${head}`]).split('\n').filter(Boolean)
    .filter((sha) => git(['diff-tree', '--no-commit-id', '--name-only', '-r', sha]).split('\n').some((file) => file && file !== notesFile))
  if (later.length > 0) {
    return { ok: false, reason: `Changes went in after the release cut recorded in the ${tag} section (${short}): ${later.map((sha) => sha.slice(0, 7)).join(', ')}. ${refresh}` }
  }
  return { ok: true, reason: `${result.reason} Nothing but the notes changed after its release cut.` }
}

function main(argv) {
  const [command, tag] = argv
  if (!['draft', 'check', 'summary', 'notes'].includes(command) || !tag) {
    console.error('Usage: node scripts/release-notes.mjs draft <vX.Y.Z> | check <tag> | summary <vX.Y.Z> | notes <vX.Y.Z>')
    return 2
  }
  if (command === 'draft') {
    draft(tag)
    return 0
  }
  const page = readFileSync(NOTES_PAGE, 'utf8')
  if (command === 'check') {
    const result = checkTag(tag)
    if (result.ok) console.log(result.reason)
    else console.error(`::error::${result.reason}`)
    return result.ok ? 0 : 1
  }
  const result = checkRelease(page, tag)
  if (!result.ok) {
    console.error(`::error::${result.reason}`)
    return 1
  }
  console.log(command === 'notes' ? releaseText(page, tag) : summaryOf(sectionFor(page, tag) ?? ''))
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
