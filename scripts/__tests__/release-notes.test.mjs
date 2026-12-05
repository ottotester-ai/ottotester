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
import { readFileSync } from 'node:fs'

import { classifyCommit, parseChangeList } from '../build-metadata.mjs'
import {
  NEWEST_MARKER,
  NOTES_PAGE,
  PLACEHOLDER_SUMMARY,
  checkRelease,
  compareVersions,
  draftChanges,
  draftSection,
  insertSection,
  isExactRelease,
  sectionFor,
  summaryOf,
} from '../release-notes.mjs'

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
