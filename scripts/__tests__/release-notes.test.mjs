/**
 * The release notes: drafting a section, the check both release
 * workflows run before they make or build a tag, and the page itself.
 *
 * The page tests read the real page, so a section someone forgot to
 * finish fails here before it can stop a release.
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { classifyCommit, parseChangeList } from '../build-metadata.mjs'
import {
  NEWEST_MARKER,
  NOTES_PAGE,
  PLACEHOLDER_SUMMARY,
  checkRelease,
  checkTag,
  codeOwners,
  commitsQuery,
  compareVersions,
  cutComment,
  draft,
  draftChanges,
  draftSection,
  insertSection,
  isExactRelease,
  releaseText,
  sectionFor,
  summaryOf,
  thanksLine,
} from '../release-notes.mjs'
import { AUTHORS_FIELDS, OPENER_FIELDS } from '../check-contributor-agreement.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

const SKELETON = `---\ntitle: Release notes\n---\n\nIntro.\n\n${NEWEST_MARKER}\n\n## Earlier releases\n\nEarly previews.\n`

/** A page with one written section per version, newest first. */
function pageWith(...versions) {
  let page = SKELETON
  for (const v of versions.slice().reverse()) {
    const section = draftSection(v, new Date('2026-10-28T12:00:00Z'), { new: ['A thing'], fixed: [], other: [] })
    page = insertSection(page, v, section.replace(PLACEHOLDER_SUMMARY, `What ${v} gives you.`))
  }
  return page
}

describe('sorting a commit', () => {
  test('feat is new, fix is fixed, anything else is other, and the prefix is dropped', () => {
    assert.deepEqual(classifyCommit('feat(#7): set each agent\'s model'), {
      group: 'new',
      type: 'feat',
      scope: '#7',
      entry: "set each agent's model",
    })
    assert.equal(classifyCommit('fix(auth): keep logos visible').group, 'fixed')
    assert.equal(classifyCommit('docs: tidy').group, 'other')
    assert.deepEqual(classifyCommit('Merge something'), { group: 'other', type: null, scope: '', entry: 'Merge something' })
    assert.equal(classifyCommit('   '), null)
  })

  test('the build\'s change list still groups the same way', () => {
    const { groups } = parseChangeList(['feat(#1): a', 'fix: b', 'chore: c'])
    assert.deepEqual(groups, { new: ['a'], fixed: ['b'], other: ['c'] })
  })
})

describe('versions', () => {
  test('only exactly vX.Y.Z is a release', () => {
    for (const t of ['v1.0.0', 'v1.1.10', 'v0.2.0']) assert.equal(isExactRelease(t), true, t)
    for (const t of ['v1.0.0-rc.1', '1.0.0', 'v1.0', 'v01.0.0', '', undefined]) assert.equal(isExactRelease(t), false, String(t))
  })

  test('versions compare by number, not as text', () => {
    assert.ok(compareVersions('v1.1.10', 'v1.1.9') > 0)
    assert.ok(compareVersions('v1.2.0', 'v1.10.0') < 0)
    assert.equal(compareVersions('v1.0.0', 'v1.0.0'), 0)
  })
})

describe('drafting a section', () => {
  test('a commit naming an issue is listed by the issue\'s title, under its commit\'s type', () => {
    const { groups } = draftChanges(
      ['feat(#1): add the thing (#2)', 'fix(#3): mend it (#4)', 'refactor(#5): move code (#6)'],
      { 1: 'Add a release notes page', 3: 'Broken link on the page', 5: 'Split the module' },
    )
    assert.deepEqual(groups, { new: ['Add a release notes page'], fixed: ['Broken link on the page'], other: ['Split the module'] })
  })

  test('no line names an issue or pull request', () => {
    const { groups, sources } = draftChanges(
      ['fix(auth): keep logos visible (#6)', 'feat(#8 Slice 6): ./ottotester update with rollback (#9)', 'feat(#5): x'],
      { 5: 'Follow-up to #4: retry the upload' },
    )
    for (const line of [...groups.new, ...groups.fixed, ...groups.other]) assert.doesNotMatch(line, /#\d/, line)
    // The terminal still says where each line came from.
    assert.ok(sources.some((s) => s.includes('PR #6')))
  })

  test('a slice of a larger issue is listed by its own title, not the larger issue\'s', () => {
    const { groups } = draftChanges(['feat(#8 Slice 6): ./ottotester update with rollback (#9)'], {
      8: '[META] Standalone-run readiness',
    })
    assert.deepEqual(groups.new, ['./ottotester update with rollback'])
  })

  test('an issue named by several commits is listed once, in its strongest group', () => {
    const { groups } = draftChanges(['fix(#7): follow-up', 'feat(#7): the feature', 'docs(#7): notes'], { 7: 'Seven' })
    assert.deepEqual(groups, { new: ['Seven'], fixed: [], other: [] })
  })

  test('dependency bumps and the daily sync are left out', () => {
    const { groups } = draftChanges([
      'chore(deps): bump React to 19.3.1 (#2)',
      'chore: daily sprint sync — regenerate SHIPPED.md [skip ci]',
      'chore(release): build the ARM half on an ARM machine (#3)',
    ])
    assert.deepEqual(groups, { new: [], fixed: [], other: ['Build the ARM half on an ARM machine'] })
  })

  test('an issue gh could not read falls back to the commit\'s own title', () => {
    assert.deepEqual(draftChanges(['feat(#9): the commit says this']).groups.new, ['The commit says this'])
  })

  test('a draft goes in newest first, below the marker, and above the closing part', () => {
    const page = pageWith('v1.2.0', 'v1.1.0')
    assert.ok(page.indexOf('## v1.2.0') < page.indexOf('## v1.1.0'))
    assert.ok(page.indexOf(NEWEST_MARKER) < page.indexOf('<a id="v1.2.0"></a>'))
    assert.ok(page.indexOf('## v1.1.0') < page.indexOf('## Earlier releases'))
    assert.doesNotMatch(page, /\n\n\n/)
  })

  test('a version the page already has is refused, and so is a page without its marker', () => {
    const page = pageWith('v1.0.0')
    const again = draftSection('v1.0.0', new Date(), { new: ['x'], fixed: [], other: [] })
    assert.throws(() => insertSection(page, 'v1.0.0', again), /already have a section for v1\.0\.0/)
    assert.throws(() => insertSection('no marker here', 'v1.0.1', again), /lost its marker/)
  })

  test('characters the docs site reads as code are escaped', () => {
    const section = draftSection('v1.0.0', new Date(), { new: ['Read the <key> setting from {env}'], fixed: [], other: [] })
    assert.ok(section.includes('- Read the \\<key\\> setting from \\{env\\}'))
  })

  test('the drafted heading carries the date, and empty groups are left out', () => {
    const section = draftSection('v1.0.0', new Date('2026-06-05T12:00:00Z'), { new: [], fixed: ['Mended'], other: [] })
    assert.match(section, /^<a id="v1\.0\.0"><\/a>\n\n## v1\.0\.0 \(June 5, 2026\)\n/)
    assert.doesNotMatch(section, /### New|### Other/)
  })
})

describe('the check before a release', () => {
  test('a written section passes, and its summary is the first paragraph', () => {
    const page = pageWith('v1.2.0', 'v1.1.0')
    assert.equal(checkRelease(page, 'v1.1.0').ok, true)
    assert.equal(summaryOf(sectionFor(page, 'v1.1.0')), 'What v1.1.0 gives you.')
  })

  test('a section ends at the next release, and the closing part is nobody\'s', () => {
    const page = pageWith('v1.2.0', 'v1.1.0')
    assert.doesNotMatch(sectionFor(page, 'v1.2.0'), /v1\.1\.0/)
    assert.doesNotMatch(sectionFor(page, 'v1.1.0'), /Earlier releases/)
  })

  test('a missing section is refused, naming the release and how to add it', () => {
    const r = checkRelease(pageWith('v1.1.0'), 'v1.2.0')
    assert.equal(r.ok, false)
    assert.match(r.reason, /no section for v1\.2\.0/)
    assert.match(r.reason, /release-notes\.mjs draft v1\.2\.0/)
  })

  test('an unedited draft is refused', () => {
    const page = insertSection(SKELETON, 'v1.2.0', draftSection('v1.2.0', new Date(), { new: ['x'], fixed: [], other: [] }))
    const r = checkRelease(page, 'v1.2.0')
    assert.equal(r.ok, false)
    assert.match(r.reason, /no summary yet/)
  })

  test('a prerelease, or anything not exactly vX.Y.Z, needs no notes', () => {
    for (const tag of ['v1.2.0-rc.1', 'v1.2.0+build.5', 'main']) assert.equal(checkRelease(SKELETON, tag).ok, true, tag)
  })
})

describe('the release notes page', () => {
  const page = readFileSync(NOTES_PAGE, 'utf8')
  const versions = [...page.matchAll(/^## (v\d+\.\d+\.\d+)\b/gm)].map((m) => m[1])

  test('every release section has a written summary', () => {
    assert.ok(versions.length > 0, 'the page has no release sections')
    for (const v of versions) assert.equal(checkRelease(page, v).ok, true, `${v}: ${checkRelease(page, v).reason}`)
  })

  test('releases run newest first, each with a link of its own', () => {
    const sorted = versions.slice().sort(compareVersions).reverse()
    assert.deepEqual(versions, sorted)
    for (const v of versions) assert.ok(page.includes(`<a id="${v}"></a>\n\n## ${v} (`), `${v} has no link of its own`)
  })

  test('the page names no issue or pull request', () => {
    assert.doesNotMatch(page, /#\d/)
  })

  test('every release from v1.0.0 on has a section', (t) => {
    let tags
    try {
      const git = process.platform === 'win32' ? 'git.exe' : 'git'
      tags = execFileSync(git, ['tag', '--list', 'v*'], { encoding: 'utf8' }).split('\n').filter(isExactRelease)
    } catch {
      tags = []
    }
    if (tags.length === 0) return t.skip('this checkout has no release tags')
    for (const tag of tags.filter((v) => compareVersions(v, 'v1.0.0') >= 0)) {
      assert.ok(versions.includes(tag), `${tag} has no section`)
    }
  })
})

// ── Thanking contributors ──────────────────────────────────────────────

/**
 * A draft over real Git history, in a repository made for the test. Only
 * GitHub is faked: `answers` says, by full commit id, what GitHub knows
 * about that commit. Account numbers: 1 is the maintainer named in
 * CODEOWNERS, 29139614 the dependency bot, 81847 an AI tool.
 */
describe('thanking contributors', () => {
  const GIT = process.platform === 'win32' ? 'git.exe' : 'git'
  const MAINTAINER = { login: 'keeper', id: 1 }

  const person = (login, id) => ({ email: `${login}@example.com`, user: { login, databaseId: id } })
  const noAccount = (email) => ({ email, user: null })
  const commitNode = (short, authors, pulls = []) => ({
    abbreviatedOid: short,
    authors: { totalCount: authors.length, nodes: authors },
    associatedPullRequests: { nodes: pulls },
  })
  const pull = (opener, commits, type = 'User') => ({
    merged: true,
    baseRefName: 'main',
    author: { __typename: type, login: opener.login, databaseId: opener.id },
    commits: { totalCount: commits.length, nodes: commits.map((commit) => ({ commit })) },
  })

  /** A repository with release v1.0.0 and a notes page, plus `commit` and
   * `tag` to grow it. */
  function repository() {
    const dir = mkdtempSync(path.join(tmpdir(), 'release-notes-'))
    const git = (...args) => execFileSync(GIT, args, {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_NAME: 'Someone', GIT_AUTHOR_EMAIL: 's@example.com', GIT_COMMITTER_NAME: 'Someone', GIT_COMMITTER_EMAIL: 's@example.com' },
    }).trim()
    git('init', '-q', '-b', 'main')
    mkdirSync(path.join(dir, '.github'))
    writeFileSync(path.join(dir, '.github', 'CODEOWNERS'), `* @${MAINTAINER.login}\n`)
    const notesPage = path.join(dir, 'release-notes.mdx')
    writeFileSync(notesPage, SKELETON)
    let n = 0
    const commit = (subject) => {
      writeFileSync(path.join(dir, 'file.txt'), String(++n))
      git('add', 'file.txt')
      git('commit', '-q', '-m', subject)
      return git('rev-parse', 'HEAD')
    }
    git('add', '-A')
    commit('chore: start')
    git('tag', 'v1.0.0')
    /** Write the summary into the drafted section and commit the page alone,
     * as the notes pull request does. */
    const commitNotes = (version) => {
      writeFileSync(notesPage, readFileSync(notesPage, 'utf8').replace(PLACEHOLDER_SUMMARY, `What ${version} gives you.`))
      git('add', 'release-notes.mdx')
      git('commit', '-q', '-m', `docs: release notes for ${version}`)
      return git('rev-parse', 'HEAD')
    }
    return { dir, notesPage, commit, commitNotes, tag: (name) => git('tag', name) }
  }

  /** A `gh` that answers from `answers`, or fails every question to GitHub's
   * API with `fail`. */
  function fakeGh(answers, { fail } = {}) {
    return (args) => {
      if (args[0] === 'issue') throw new Error('no such issue')
      if (args[0] === 'repo') return 'acme/engine'
      if (fail) throw fail
      if (args[0] === 'api' && args[1] === `users/${MAINTAINER.login}`) return String(MAINTAINER.id)
      if (args[0] === 'api' && args[1] === 'graphql') {
        const query = args.find((a) => a.startsWith('query='))
        const repository = {}
        for (const [, i, sha] of query.matchAll(/c(\d+):object\(oid:"([0-9a-f]{40})"\)/g)) repository[`c${i}`] = answers[sha]
        return JSON.stringify({ data: { repository } })
      }
      throw new Error(`unexpected gh ${args.join(' ')}`)
    }
  }

  function draftOf(repo, version, gh) {
    const log = []
    draft(version, { cwd: repo.dir, notesPage: repo.notesPage, gh, log: (line) => log.push(line) })
    const section = sectionFor(readFileSync(repo.notesPage, 'utf8'), version)
    return { section, log: log.join('\n') }
  }

  test('thanks an outside co-author on a squash commit, each account once, sorted, and nobody after the cut', () => {
    const repo = repository()
    const answers = {}
    // A maintainer's squash commit, with an outside co-author.
    let sha = repo.commit('feat: export a run as a file')
    answers[sha] = commitNode(sha.slice(0, 7), [person('keeper', 1), person('Zed', 50)], [pull(MAINTAINER, [])])
    // Alice's pull request: GitHub names her account twice, with different capitals.
    sha = repo.commit('fix: keep an empty list readable')
    answers[sha] = commitNode(sha.slice(0, 7), [person('Alice', 20)], [pull({ login: 'alice', id: 20 }, [commitNode('aaaaaaa', [person('ALICE', 20)])])])
    // Another change of Alice's, where GitHub spells her name another way.
    sha = repo.commit('fix: a second change of Alice\'s')
    answers[sha] = commitNode(sha.slice(0, 7), [person('aLiCe', 20)])
    // Bob's commit, with no pull request.
    sha = repo.commit('fix: a typo on the sign-in page')
    answers[sha] = commitNode(sha.slice(0, 7), [person('bob', 30)])
    // The dependency bot's pull request, with an AI tool as co-author.
    sha = repo.commit('fix: retry a dropped upload')
    answers[sha] = commitNode(sha.slice(0, 7), [person('renovate[bot]', 29139614), person('claude', 81847)], [pull({ login: 'renovate[bot]', id: 29139614 }, [], 'Bot')])
    repo.tag('v1.1.0')
    const cut = sha
    // After the cut.
    sha = repo.commit('feat: something later')
    answers[sha] = commitNode(sha.slice(0, 7), [person('late', 60)])

    const { section, log } = draftOf(repo, 'v1.1.0', fakeGh(answers))
    // One account under three spellings is one person: which spelling shows
    // doesn't matter.
    assert.match(section, /^Thanks to @alice, @bob and @Zed for their contributions\.$/im)
    assert.equal(section.match(/@alice/gi).length, 1)
    assert.doesNotMatch(section, /@late|@keeper|renovate|@claude/)
    assert.ok(section.endsWith(cutComment(cut)), 'the section records its cut last')
    assert.match(log, /The thank-you line: Thanks to @alice/i)
    // The summary and the check read the section as before.
    assert.equal(summaryOf(section), PLACEHOLDER_SUMMARY)
  })

  test('has no thank-you line when every change is by maintainers, listed bots and listed AI tools', () => {
    const repo = repository()
    const answers = {}
    let sha = repo.commit('feat: a maintainer change')
    answers[sha] = commitNode(sha.slice(0, 7), [person('keeper', 1), person('claude', 81847)], [pull(MAINTAINER, [])])
    sha = repo.commit('fix: a bumped library')
    answers[sha] = commitNode(sha.slice(0, 7), [person('renovate[bot]', 29139614)], [pull({ login: 'renovate[bot]', id: 29139614 }, [], 'Bot')])

    const { section, log } = draftOf(repo, 'v1.1.0', fakeGh(answers))
    assert.doesNotMatch(section, /Thanks to/)
    assert.match(log, /No thank-you line\./)
  })

  test('keeps the known names and prints the change when GitHub has no account for someone', () => {
    const repo = repository()
    const answers = {}
    let sha = repo.commit('fix: a known person')
    answers[sha] = commitNode(sha.slice(0, 7), [person('dana', 40)])
    sha = repo.commit('fix: someone GitHub does not know')
    const unknownShort = sha.slice(0, 7)
    answers[sha] = commitNode(unknownShort, [person('dana', 40), noAccount('someone@example.org')])

    const { section, log } = draftOf(repo, 'v1.1.0', fakeGh(answers))
    assert.ok(section.includes('Thanks to @dana for their contributions.'))
    assert.match(log, new RegExp(`GitHub has no account for someone in these changes.*${unknownShort}`))
  })

  test("prints the change when a pull request's opener has no account any more", () => {
    const repo = repository()
    const answers = {}
    const sha = repo.commit('fix: from someone who left GitHub')
    const pullWithoutOpener = { ...pull({ login: '', id: null }, []), author: null }
    answers[sha] = commitNode(sha.slice(0, 7), [person('erin', 70)], [pullWithoutOpener])

    const { section, log } = draftOf(repo, 'v1.1.0', fakeGh(answers))
    assert.ok(section.includes('Thanks to @erin for their contributions.'))
    assert.match(log, new RegExp(`GitHub has no account for someone in these changes.*${sha.slice(0, 7)}`))
  })

  test('leaves the line out, and says why and which changes, when GitHub does not answer in time', () => {
    const repo = repository()
    const sha = repo.commit('fix: anything')
    const timeout = Object.assign(new Error('spawnSync gh ETIMEDOUT'), { code: 'ETIMEDOUT' })

    const { section, log } = draftOf(repo, 'v1.1.0', fakeGh({}, { fail: timeout }))
    assert.doesNotMatch(section, /Thanks to/)
    assert.match(log, /No thank-you line: GitHub did not answer within 15 seconds\./)
    assert.ok(log.includes(sha.slice(0, 7)))
    // The rest of the draft is still written.
    assert.ok(section.includes('A typo') === false && section.includes('Anything'))
  })

  test('the published release shows the thank-you line after the summary', () => {
    const section = draftSection('v1.1.0', new Date('2026-12-07T12:00:00Z'), { new: ['A thing'], fixed: [], other: [] }, { thanks: thanksLine(['alice', 'bob']), cut: 'a'.repeat(40) })
    const page = insertSection(SKELETON, 'v1.1.0', section.replace(PLACEHOLDER_SUMMARY, 'What v1.1.0 gives you.'))
    assert.equal(releaseText(page, 'v1.1.0'), 'What v1.1.0 gives you.\n\nThanks to @alice and @bob for their contributions.')
    assert.equal(summaryOf(sectionFor(page, 'v1.1.0')), 'What v1.1.0 gives you.')
    // With no line, the release says only the summary.
    const plain = insertSection(SKELETON, 'v1.1.0', draftSection('v1.1.0', new Date(), { new: ['A thing'], fixed: [], other: [] }).replace(PLACEHOLDER_SUMMARY, 'Only this.'))
    assert.equal(releaseText(plain, 'v1.1.0'), 'Only this.')
    // The release workflow publishes that text.
    const workflow = readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'), 'utf8')
    assert.match(workflow, /node scripts\/release-notes\.mjs notes "\$TAG" > release-summary\.txt/)
  })

  test('the release check passes when only the notes changed after the cut', () => {
    const repo = repository()
    const sha = repo.commit('fix: a change')
    const answers = { [sha]: commitNode(sha.slice(0, 7), [person('dana', 40)]) }
    draftOf(repo, 'v1.1.0', fakeGh(answers))
    repo.commitNotes('v1.1.0')
    repo.tag('v1.1.0')
    const result = checkTag('v1.1.0', { cwd: repo.dir, notesPage: repo.notesPage })
    assert.equal(result.ok, true, result.reason)
  })

  test('the release check fails, naming the change and what to do, when something else went in after the cut', () => {
    const repo = repository()
    const sha = repo.commit('fix: a change')
    const answers = { [sha]: commitNode(sha.slice(0, 7), [person('dana', 40)]) }
    draftOf(repo, 'v1.1.0', fakeGh(answers))
    const late = repo.commit('fix: merged after the draft')
    const notes = repo.commitNotes('v1.1.0')
    // Before the tag is made, the check reads the current commit.
    let result = checkTag('v1.1.0', { cwd: repo.dir, notesPage: repo.notesPage })
    assert.equal(result.ok, false)
    const listed = /\): ([^.]*)\./.exec(result.reason)[1]
    assert.equal(listed, late.slice(0, 7), 'only the late change is listed; the notes-only commit is allowed')
    assert.ok(result.reason.endsWith(`update the thank-you line in the v1.1.0 section, and change its cut comment to ${notes}.`), result.reason)
    // And once it is tagged, the tag's commit.
    repo.tag('v1.1.0')
    result = checkTag('v1.1.0', { cwd: repo.dir, notesPage: repo.notesPage })
    assert.equal(result.ok, false)
    assert.ok(result.reason.includes(late.slice(0, 7)))
  })

  test('the release check passes a section drafted before cuts were recorded', () => {
    const repo = repository()
    repo.commit('fix: a change')
    const page = insertSection(SKELETON, 'v1.1.0', draftSection('v1.1.0', new Date(), { new: [], fixed: ['A change'], other: [] }).replace(PLACEHOLDER_SUMMARY, 'What v1.1.0 gives you.'))
    writeFileSync(repo.notesPage, page)
    repo.commit('fix: another change')
    assert.equal(checkTag('v1.1.0', { cwd: repo.dir, notesPage: repo.notesPage }).ok, true)
  })

  test("asks GitHub with the agreement check's own fields, so both read the same answer", () => {
    const query = commitsQuery(['a'.repeat(40)])
    assert.ok(query.includes(AUTHORS_FIELDS) && query.includes(OPENER_FIELDS))
    assert.match(AUTHORS_FIELDS, /authors\(first:100\)/)
  })

  test('names three or more people with commas and "and"', () => {
    assert.equal(thanksLine(['a']), 'Thanks to @a for their contributions.')
    assert.equal(thanksLine(['a', 'b', 'c']), 'Thanks to @a, @b and @c for their contributions.')
    assert.equal(thanksLine([]), '')
  })

  test('reads the usernames CODEOWNERS names, leaving out teams', () => {
    assert.deepEqual(codeOwners('# owners\n* @keeper @acme/team\n/docs/ @writer  # docs\n'), ['keeper', 'writer'])
  })
})
