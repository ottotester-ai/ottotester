/**
 * The contributor agreement check: who must sign, what counts as a signature,
 * what is saved, and what the check says.
 *
 * Whole runs go through a stand-in for GitHub's API that holds the pull
 * requests, the agreement and the signatures repository, so what is saved and
 * in which order is what the real API would see. The agreement text here is a
 * stand-in too.
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  AGREEMENT_FILE, AgreementUnreadable, CHECK_NAME, CheckStop, lists, parseAiTools, parseSkippedAccounts, readAgreement, run, signaturePath, textsPath, whoMustSign,
} from '../check-contributor-agreement.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

const sentenceFor = (version) => `I have read and agree to the OttoTester Contributor Agreement, Version ${version}, and this comment is my signature.`
/** A stand-in agreement. `extra` makes another text of the same version. */
const agreementText = (version, extra = '') => `# OttoTester Contributor Agreement\n\n**Version ${version}**\n\n**Company:** Acme\n\nA stand-in for the real text.${extra}\n\n\`\`\`text\n${sentenceFor(version)}\n\`\`\`\n`
const sha256 = (text) => createHash('sha256').update(text).digest('hex')

const MAINTAINER = { account: 1, login: 'maintainer' }
const UPDATES_APP = { account: 2, login: 'updates[bot]' }
const AI_TOOL = { account: 3, login: 'ai-tool' }
const ALICE = { account: 100, login: 'alice' }
const BOB = { account: 200, login: 'bob' }
const SKIPPED = '1  a maintainer\n2  the app that sends updates\n'
const AI_TOOLS = '3  an AI tool\ntool@ai.example  an AI tool with no account\n'
const AI_WITH_NO_ACCOUNT = { account: null, login: '', email: 'Tool@ai.example' }

const person = (who) => ({ ...who, isPerson: true })
let commits = 0
const commit = (...authors) => ({ short: `c${++commits}`.padEnd(7, '0'), authors: authors.map((a) => ({ email: `${a.login}@mail.example`, ...a })) })

/**
 * A stand-in for GitHub. `prs` are open pull requests for main unless they say
 * otherwise. `at` is its clock, which dates both the reading of the agreement
 * and the comments `say` posts.
 */
function gitHub({ agreement = agreementText(1), prs = [] } = {}) {
  const state = { agreement, at: Date.parse('2026-12-01T12:00:00Z'), files: new Map(), statuses: [], calls: [], prs, fail: () => null }
  for (const pr of prs) Object.assign(pr, { comments: pr.comments ?? [], head: pr.head ?? `head-${pr.number}`, state: pr.state ?? 'OPEN', base: pr.base ?? 'main' })
  let nextId = 1
  const find = (number) => state.prs.find((pr) => pr.number === number)
  const addComment = (number, body, who, own = false) => {
    const id = nextId++
    const comment = { databaseId: id, url: `https://github.com/acme/engine/pull/${number}#issuecomment-${id}`, body, createdAt: new Date(state.at).toISOString().replace('.000', ''), lastEditedAt: null, viewerDidAuthor: own, author: who && { __typename: who.type ?? 'User', login: who.login, databaseId: who.account } }
    find(number).comments.push(comment)
    return comment
  }

  const json = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { date: new Date(state.at).toUTCString() } })
  const pages = (all, after, size) => {
    const start = Number(after ?? 0)
    return { pageInfo: { hasNextPage: start + size < all.length, endCursor: String(start + size) }, nodes: all.slice(start, start + size) }
  }

  async function fetchImpl(url, { method, headers, body: raw }) {
    const u = new URL(url)
    const body = raw ? JSON.parse(raw) : undefined
    const call = `${method} ${u.pathname}`
    state.calls.push(call)
    const failed = state.fail(call, body)
    if (failed) return json(failed, { message: 'refused' })

    if (u.pathname === '/graphql') {
      const { number, after } = body.variables
      const pr = find(number)
      if (body.query.includes('comments(first')) return json(200, { data: { repository: { pullRequest: { comments: pages(pr.comments, after, 100) } } } })
      const nodes = pr.commits.map((c) => ({ commit: { abbreviatedOid: c.short, authors: { totalCount: c.authorCount ?? c.authors.length, nodes: c.authors.map((a) => ({ email: a.email, user: a.account ? { login: a.login, databaseId: a.account } : null })) } } }))
      return json(200, { data: { repository: { pullRequest: {
        state: pr.state, baseRefName: pr.base, headRefOid: pr.head,
        author: pr.opener && { __typename: pr.opener.isPerson ? 'User' : 'Bot', login: pr.opener.login, databaseId: pr.opener.account },
        commits: { totalCount: pr.commitCount ?? nodes.length, ...pages(nodes, after, 100) },
      } } } })
    }
    if (u.pathname === '/repos/acme/engine/pulls') {
      const page = Number(u.searchParams.get('page'))
      const rows = state.prs.filter((pr) => pr.state === 'OPEN' && pr.base === u.searchParams.get('base'))
      return json(200, rows.slice((page - 1) * 100, page * 100).map((pr) => ({ number: pr.number, head: { sha: pr.head } })))
    }
    if (u.pathname === `/repos/acme/engine/contents/${AGREEMENT_FILE}`) {
      if (state.agreement === null) return json(404, {})
      return new Response(state.agreement, { status: 200, headers: { date: new Date(state.at).toUTCString() } })
    }
    const status = /^\/repos\/acme\/engine\/statuses\/(.+)$/.exec(u.pathname)
    if (status) {
      state.statuses.push({ sha: status[1], ...body })
      return json(201, {})
    }
    const posted = /^\/repos\/acme\/engine\/issues\/(\d+)\/comments$/.exec(u.pathname)
    if (posted) {
      addComment(Number(posted[1]), body.body, { login: 'github-actions', type: 'Bot' }, true)
      return json(201, {})
    }
    const edited = /^\/repos\/acme\/engine\/issues\/comments\/(\d+)$/.exec(u.pathname)
    if (edited) {
      state.prs.flatMap((pr) => pr.comments).find((c) => c.databaseId === Number(edited[1])).body = body.body
      return json(200, {})
    }

    // The signatures repository, which only its own token can reach.
    if (headers.Authorization !== 'Bearer signatures-token') return json(404, {})
    if (u.pathname === '/repos/acme/signatures') return json(200, {})
    const file = u.pathname.replace('/repos/acme/signatures/contents/', '')
    if (method === 'PUT') {
      if (state.files.has(file)) return json(422, { message: '"sha" wasn\'t supplied.' })
      state.files.set(file, JSON.parse(Buffer.from(body.content, 'base64').toString('utf8')))
      return json(201, {})
    }
    if (state.files.has(file)) return json(200, state.files.get(file))
    const inside = [...state.files.keys()].filter((f) => f.startsWith(`${file}/`)).map((f) => ({ name: f.slice(file.length + 1) }))
    return inside.length > 0 ? json(200, inside) : json(404, {})
  }

  return {
    ...state,
    state,
    pr: find,
    /** Post a comment as someone, a minute after whatever came before. */
    say(number, who, body) {
      state.at += 60_000
      return addComment(number, body, who)
    },
    sign(number, who, version = 1) {
      return this.say(number, who, sentenceFor(version))
    },
    async run(options = {}) {
      state.at += 60_000
      await run({ repo: 'acme/engine', token: 'token', signaturesRepo: 'acme/signatures', signaturesToken: 'signatures-token', skippedAccounts: SKIPPED, aiTools: AI_TOOLS, every: true, runUrl: 'https://run.example', fetchImpl, sleep: async () => {}, log: () => {}, ...options })
    },
    /** What the check says about a pull request: its latest commit's latest status. */
    check(number) {
      return state.statuses.findLast((s) => s.sha === find(number).head)
    },
    /** The check's own comments on a pull request. */
    checkComments(number) {
      return find(number).comments.filter((c) => c.viewerDidAuthor).map((c) => c.body)
    },
    signature(who, version = 1) {
      return state.files.get(signaturePath(version, who.account))
    },
  }
}

const pullRequest = (number, opener, ...list) => ({ number, opener, commits: list })

describe('the agreement file', () => {
  test('gives its version, its sentence, and the SHA-256 of its bytes', () => {
    const text = agreementText(3)
    const read = readAgreement(Buffer.from(text))
    assert.equal(read.version, 3)
    assert.equal(read.sentence, sentenceFor(3))
    assert.equal(read.textSha256, sha256(text))
  })

  for (const [what, text] of [
    ['has no version line', agreementText(1).replace('**Version 1**', '')],
    ['has two version lines', agreementText(1).replace('**Version 1**', '**Version 1**\n\n**Version 2**')],
    ['has no sentence', agreementText(1).replace(/```[\s\S]*```/, '')],
    ['has two code blocks', `${agreementText(1)}\n\`\`\`text\nanother\n\`\`\`\n`],
    ["has a sentence that names another version", agreementText(1).replace(sentenceFor(1), sentenceFor(2))],
    ['has a sentence whose version only starts the same', agreementText(1).replace(sentenceFor(1), sentenceFor(12))],
    ['has a sentence on two lines', agreementText(1).replace(', Version 1, and', ', Version 1,\nand')],
  ]) {
    test(`is refused when it ${what}`, () => assert.throws(() => readAgreement(Buffer.from(text)), AgreementUnreadable))
  }

  test('is refused when it is not UTF-8, so its recorded words always give its fingerprint', () => {
    assert.throws(() => readAgreement(Buffer.concat([Buffer.from(agreementText(1)), Buffer.from([0xff])])), AgreementUnreadable)
  })

  test('in this repo can be read, with the same line endings on every machine', () => {
    const bytes = readFileSync(path.join(REPO_ROOT, AGREEMENT_FILE))
    assert.ok(readAgreement(bytes).version >= 1)
    assert.ok(!bytes.includes('\r'), 'a carriage return would give the text another fingerprint')
  })
})

describe('the lists', () => {
  test('take the first word of each line, and the rest says who it is', () => {
    assert.deepEqual([...parseSkippedAccounts(SKIPPED)], [1, 2])
    assert.deepEqual([...parseAiTools(AI_TOOLS).accounts], [3])
    assert.deepEqual([...parseAiTools(AI_TOOLS).addresses], ['tool@ai.example'])
  })

  test('refuse a username, which can change hands', () => {
    assert.throws(() => parseSkippedAccounts('maintainer  a maintainer'), CheckStop)
    assert.throws(() => parseAiTools('ai-tool  an AI tool'), CheckStop)
  })

  test('a list that cannot be read leaves the check failed', async () => {
    const gh = gitHub({ prs: [pullRequest(7, person(MAINTAINER), commit(MAINTAINER))] })
    await assert.rejects(gh.run({ skippedAccounts: 'maintainer' }), CheckStop)
    assert.equal(gh.check(7).state, 'error')
  })
})

describe('who must sign', () => {
  const lists = { skipped: parseSkippedAccounts(SKIPPED), aiTools: parseAiTools(AI_TOOLS) }
  const who = (pr) => {
    const { people, problems } = whoMustSign({ ...pr, commits: pr.commits.map((c) => ({ authorCount: c.authors.length, ...c })), commitCount: pr.commitCount ?? pr.commits.length }, lists)
    return { people: [...people.values()], problems }
  }

  test('every author and co-author of every commit, each once', () => {
    assert.deepEqual(who(pullRequest(1, person(ALICE), commit(ALICE, BOB), commit(BOB))), { people: ['alice', 'bob'], problems: [] })
  })

  test("the author of someone else's commits in a maintainer's pull request", () => {
    assert.deepEqual(who(pullRequest(1, person(MAINTAINER), commit(MAINTAINER), commit(ALICE))).people, ['alice'])
  })

  test("the opener, even when every commit names a maintainer: anyone can use a maintainer's address", () => {
    assert.deepEqual(who(pullRequest(1, person(ALICE), commit(MAINTAINER))).people, ['alice'])
  })

  test('nobody, for only maintainers or for the app that sends updates', () => {
    assert.deepEqual(who(pullRequest(1, person(MAINTAINER), commit(MAINTAINER))), { people: [], problems: [] })
    assert.deepEqual(who(pullRequest(1, { ...UPDATES_APP, isPerson: false }, commit(UPDATES_APP), commit(UPDATES_APP, MAINTAINER))), { people: [], problems: [] })
  })

  test('only the person, when a listed AI tool is a co-author, by account or by address', () => {
    assert.deepEqual(who(pullRequest(1, person(ALICE), commit(ALICE, AI_TOOL), commit(AI_TOOL, ALICE), commit(ALICE, AI_WITH_NO_ACCOUNT))), { people: ['alice'], problems: [] })
  })

  test('a commit by only AI tools fails and asks for a person', () => {
    const { problems } = who(pullRequest(1, person(ALICE), commit(AI_TOOL, AI_WITH_NO_ACCOUNT)))
    assert.equal(problems.length, 1)
    assert.match(problems[0], /names only an AI tool as its author\. Add a person as its author\./)
  })

  test('a pull request an AI tool or another app opened fails and asks for a person', () => {
    for (const opener of [person(AI_TOOL), { ...AI_TOOL, isPerson: false }, { account: 9, login: 'other[bot]', isPerson: false }]) {
      assert.match(who(pullRequest(1, opener, commit(ALICE))).problems[0], /A person must open it\./)
    }
  })

  test('a pull request whose opener is gone fails', () => {
    assert.match(who(pullRequest(1, null, commit(ALICE))).problems[0], /no longer exists/)
  })

  test('an address linked to no account fails, names the commit, and says which author', () => {
    const c = commit(ALICE, { account: null, login: '', email: 'x@mail.example' })
    const { problems } = who(pullRequest(1, person(ALICE), c))
    assert.deepEqual(problems, [`Commit \`${c.short}\` has a co-author whose email address isn't linked to a GitHub account. Use an email address linked to your GitHub account, such as your GitHub no-reply address.`])
    assert.match(who(pullRequest(1, person(MAINTAINER), commit({ account: null, login: '', email: 'x@mail.example' }))).problems[0], /has an author whose email address/)
  })

  test('an app that is on no list, as an author, fails', () => {
    assert.match(who(pullRequest(1, person(MAINTAINER), commit({ account: 9, login: 'other[bot]' }))).problems[0], /an app can't sign/)
  })

  test('250 commits, or a list that came back short, fails: some could be out of sight', () => {
    const many = Array.from({ length: 249 }, () => commit(MAINTAINER))
    assert.deepEqual(who(pullRequest(1, person(MAINTAINER), ...many)).problems, [])
    assert.match(who(pullRequest(1, person(MAINTAINER), ...many, commit(MAINTAINER))).problems[0], /too many commits/)
    assert.match(who({ ...pullRequest(1, person(MAINTAINER), commit(MAINTAINER)), commitCount: 2 }).problems[0], /too many commits/)
  })

  test("a commit with more authors than GitHub gave fails", () => {
    assert.match(who(pullRequest(1, person(MAINTAINER), { ...commit(MAINTAINER), authorCount: 101 })).problems[0], /authors that can't be read/)
  })
})

describe('a pull request', () => {
  test("fails with one comment that lists who must sign and the exact sentence, and isn't repeated", async () => {
    const gh = gitHub({ prs: [pullRequest(7, person(ALICE), commit(ALICE, BOB))] })
    await gh.run()
    await gh.run()
    assert.equal(gh.check(7).state, 'failure')
    assert.equal(gh.check(7).context, CHECK_NAME)
    assert.ok(gh.check(7).description.length <= 140)
    const comments = gh.checkComments(7)
    assert.equal(comments.length, 1)
    assert.match(comments[0], /- @alice\n- @bob/)
    assert.ok(comments[0].includes(`\n\`\`\`text\n${sentenceFor(1)}\n\`\`\`\n\nYou only do this once, unless the agreement changes.`))
  })

  test('passes only when everyone has signed, and the comment says so', async () => {
    const gh = gitHub({ prs: [pullRequest(7, person(ALICE), commit(ALICE, BOB))] })
    await gh.run()
    gh.sign(7, ALICE)
    await gh.run()
    assert.equal(gh.check(7).state, 'failure')
    assert.match(gh.checkComments(7)[0], /- @bob/)
    assert.doesNotMatch(gh.checkComments(7)[0], /@alice/)
    gh.sign(7, BOB)
    await gh.run()
    assert.equal(gh.check(7).state, 'success')
    assert.equal(gh.checkComments(7).length, 1)
    assert.match(gh.checkComments(7)[0], /Everyone who must sign for this pull request has signed/)
  })

  test('saves who signed, the version, the text, the date, the words and the link, before the check passes', async () => {
    const gh = gitHub({ prs: [pullRequest(7, person(ALICE), commit(ALICE))] })
    await gh.run()
    const comment = gh.sign(7, ALICE)
    await gh.run()
    assert.deepEqual(gh.signature(ALICE), {
      account: 100,
      username: 'alice',
      version: 1,
      textSha256: sha256(agreementText(1)),
      signedAt: comment.createdAt,
      comment: { url: comment.url, words: sentenceFor(1) },
    })
    const saved = gh.calls.findIndex((c) => c === `PUT /repos/acme/signatures/contents/${signaturePath(1, 100)}`)
    const passed = gh.calls.findLastIndex((c) => c.startsWith('POST /repos/acme/engine/statuses/'))
    assert.ok(saved >= 0 && saved < passed)
  })

  test('of only maintainers passes with no signature and no comment, and never reaches the signatures or the agreement', async () => {
    const gh = gitHub({ agreement: null, prs: [pullRequest(7, person(MAINTAINER), commit(MAINTAINER))] })
    await gh.run({ signaturesToken: undefined })
    assert.equal(gh.check(7).state, 'success')
    assert.deepEqual(gh.checkComments(7), [])
    assert.ok(!gh.calls.some((c) => c.includes('/signatures')))
  })

  test('with a problem fails even when everyone has signed', async () => {
    const gh = gitHub({ prs: [pullRequest(7, person(ALICE), commit(ALICE), commit(AI_TOOL))] })
    await gh.run()
    gh.sign(7, ALICE)
    await gh.run()
    assert.ok(gh.signature(ALICE))
    assert.equal(gh.check(7).state, 'failure')
    assert.match(gh.checkComments(7)[0], /This must be fixed before it can merge:\n- Commit[^]*editing this pull request's description, runs the check again\./)
  })

  test('with a new commit is checked again: it passes if everyone has signed, and fails if a new author has not', async () => {
    const gh = gitHub({ prs: [pullRequest(7, person(ALICE), commit(ALICE))] })
    await gh.run()
    gh.sign(7, ALICE)
    await gh.run()
    Object.assign(gh.pr(7), { head: 'second', commits: [...gh.pr(7).commits, commit(ALICE)] })
    assert.equal(gh.check(7), undefined, 'a new commit starts with no answer')
    await gh.run({ every: false, commits: ['second', 'head-7'] })
    assert.equal(gh.check(7).state, 'success')
    Object.assign(gh.pr(7), { head: 'third', commits: [...gh.pr(7).commits, commit(BOB)] })
    await gh.run({ every: false, commits: ['third', 'second'] })
    assert.equal(gh.check(7).state, 'failure')
  })

  test('opened by someone who signed on an earlier one passes with no new comment', async () => {
    const gh = gitHub({ prs: [pullRequest(7, person(ALICE), commit(ALICE)), { ...pullRequest(8, person(ALICE), commit(ALICE)), state: 'CLOSED' }] })
    await gh.run()
    gh.sign(7, ALICE)
    await gh.run({ every: false, number: 7 })
    gh.pr(8).state = 'OPEN'
    await gh.run({ every: false, commits: ['head-8'] })
    assert.equal(gh.check(8).state, 'success')
    assert.deepEqual(gh.checkComments(8), [])
  })

  test('that is closed, or not for main, is left alone', async () => {
    const gh = gitHub({ prs: [{ ...pullRequest(7, person(ALICE), commit(ALICE)), state: 'CLOSED' }, { ...pullRequest(8, person(ALICE), commit(ALICE)), base: 'other' }] })
    await gh.run({ every: false, commits: ['head-7', 'head-8'] })
    assert.deepEqual(gh.statuses, [])
  })

  test('that moves to a new commit while it is being read is left to the run for that commit', async () => {
    const gh = gitHub({ prs: [pullRequest(7, person(ALICE), commit(ALICE))] })
    gh.state.fail = (call) => {
      if (call === 'POST /graphql') gh.pr(7).head = 'moved'
      return null
    }
    await gh.run({ every: false, commits: ['head-7'] })
    assert.deepEqual(gh.statuses, [])
    assert.deepEqual(gh.checkComments(7), [])
  })

  test('with more than 100 commits and comments has every one read', async () => {
    const gh = gitHub({ prs: [pullRequest(7, person(MAINTAINER), ...Array.from({ length: 149 }, () => commit(MAINTAINER)), commit(BOB))] })
    await gh.run()
    assert.match(gh.checkComments(7)[0], /- @bob/)
    for (let i = 0; i < 120; i++) gh.say(7, ALICE, 'a comment')
    gh.sign(7, BOB)
    await gh.run()
    assert.equal(gh.check(7).state, 'success')
    assert.equal(gh.checkComments(7).length, 1)
  })
})

describe('what counts as a signature', () => {
  /** A pull request by Alice that has been checked once, so the text is recorded. */
  async function waiting() {
    const gh = gitHub({ prs: [pullRequest(7, person(ALICE), commit(ALICE))] })
    await gh.run()
    return gh
  }

  test('the sentence, with nothing but space around it', async () => {
    const gh = await waiting()
    gh.say(7, ALICE, `\r\n  ${sentenceFor(1)}\r\n`)
    await gh.run()
    assert.equal(gh.check(7).state, 'success')
  })

  for (const [what, words] of [
    ['with words added', `${sentenceFor(1)} Thanks!`],
    ['quoted', `> ${sentenceFor(1)}`],
    ['in other letters', sentenceFor(1).toLowerCase()],
    ['without its full stop', sentenceFor(1).slice(0, -1)],
    ['for another version', sentenceFor(2)],
  ]) {
    test(`not the sentence ${what}`, async () => {
      const gh = await waiting()
      gh.say(7, ALICE, words)
      await gh.run()
      assert.equal(gh.check(7).state, 'failure')
      assert.equal(gh.signature(ALICE), undefined)
    })
  }

  test("not someone else's comment: it signs nobody, not even its poster", async () => {
    const gh = await waiting()
    gh.sign(7, BOB)
    await gh.run()
    assert.equal(gh.check(7).state, 'failure')
    assert.equal(gh.signature(ALICE), undefined)
    assert.equal(gh.signature(BOB), undefined)
  })

  test('not a comment by an app with the same number, or by an account that is gone', async () => {
    const gh = await waiting()
    gh.sign(7, { ...ALICE, type: 'Bot' })
    gh.say(7, null, sentenceFor(1))
    await gh.run()
    assert.equal(gh.check(7).state, 'failure')
  })

  test('not a comment that was edited, even back to the sentence', async () => {
    const gh = await waiting()
    gh.sign(7, ALICE).lastEditedAt = '2026-12-01T13:00:00Z'
    await gh.run()
    assert.equal(gh.check(7).state, 'failure')
    gh.sign(7, ALICE)
    await gh.run()
    assert.equal(gh.check(7).state, 'success')
  })

  test('not a comment posted before the text was recorded, and one after it does count', async () => {
    const gh = gitHub({ prs: [pullRequest(7, person(ALICE), commit(ALICE))] })
    gh.sign(7, ALICE)
    await gh.run()
    assert.equal(gh.check(7).state, 'failure')
    assert.equal(gh.signature(ALICE), undefined)
    gh.sign(7, ALICE)
    await gh.run()
    assert.equal(gh.check(7).state, 'success')
  })

  test("not a comment for a later version, posted before that version was on main: its commit's date doesn't matter", async () => {
    const gh = await waiting()
    gh.sign(7, ALICE, 2)
    gh.state.agreement = agreementText(2)
    await gh.run()
    assert.equal(gh.check(7).state, 'failure')
    assert.equal(gh.signature(ALICE, 2), undefined)
  })
})

describe('the recorded text', () => {
  test('is saved once, with its version, fingerprint, words and time, before any signature', async () => {
    const gh = gitHub({ prs: [pullRequest(7, person(ALICE), commit(ALICE))] })
    await gh.run()
    const seen = new Date(gh.state.at).toISOString()
    const file = `${textsPath(1)}/${sha256(agreementText(1))}.json`
    assert.deepEqual(gh.files.get(file), { version: 1, textSha256: sha256(agreementText(1)), recordedAt: seen, text: agreementText(1) })
    gh.sign(7, ALICE)
    await gh.run()
    assert.equal(gh.calls.filter((c) => c === `PUT /repos/acme/signatures/contents/${file}`).length, 1)
  })

  for (const [what, changed] of [
    ['only fixes spelling', agreementText(1, ' Fixed.')],
    ['only names another company', agreementText(1).replace('**Company:** Acme', '**Company:** Other')],
  ]) {
    test(`that ${what} keeps earlier signatures, and a later one saves the new fingerprint`, async () => {
      const gh = gitHub({ prs: [pullRequest(7, person(ALICE), commit(ALICE)), pullRequest(8, person(BOB), commit(BOB))] })
      await gh.run()
      gh.sign(7, ALICE)
      await gh.run()
      gh.state.agreement = changed
      await gh.run()
      assert.equal(gh.check(7).state, 'success')
      gh.sign(8, BOB)
      await gh.run()
      assert.equal(gh.check(8).state, 'success')
      assert.equal(gh.signature(ALICE).textSha256, sha256(agreementText(1)))
      assert.notEqual(sha256(changed), sha256(agreementText(1)))
      assert.equal(gh.signature(BOB).textSha256, sha256(changed))
    })
  }

  test('is the newest from before the comment, when saving the signature had to wait for a later run', async () => {
    const gh = gitHub({ prs: [pullRequest(7, person(ALICE), commit(ALICE))] })
    await gh.run()
    gh.sign(7, ALICE)
    gh.state.fail = (call) => (call.startsWith('PUT') ? 500 : null)
    await assert.rejects(gh.run())
    gh.state.fail = () => null
    gh.state.agreement = agreementText(1, ' Fixed.')
    await gh.run()
    assert.equal(gh.check(7).state, 'success')
    assert.equal(gh.signature(ALICE).textSha256, sha256(agreementText(1)))
  })

  for (const [what, change] of [
    ['in its words', { text: agreementText(1, ' Changed.') }],
    ['to another version', { text: agreementText(2) }],
    ['to something that is no agreement', { text: 'Changed.' }],
    ['in its time', { recordedAt: 'yesterday' }],
  ]) {
    test(`that was changed by hand ${what} stops the check`, async () => {
      const gh = gitHub({ prs: [pullRequest(7, person(ALICE), commit(ALICE))] })
      await gh.run()
      Object.assign(gh.files.get(`${textsPath(1)}/${sha256(agreementText(1))}.json`), change)
      gh.sign(7, ALICE)
      await assert.rejects(gh.run(), /is not a recorded text/)
      assert.equal(gh.check(7).state, 'error')
    })
  }

  test('whose sentence had a spelling fix takes the new sentence only once it is recorded', async () => {
    const gh = gitHub({ prs: [pullRequest(7, person(ALICE), commit(ALICE))] })
    await gh.run()
    gh.state.agreement = agreementText(1).replace('my signature.', 'my own signature.')
    const fixed = sentenceFor(1).replace('my signature.', 'my own signature.')
    gh.say(7, ALICE, fixed)
    await gh.run()
    assert.equal(gh.check(7).state, 'failure')
    gh.say(7, ALICE, fixed)
    await gh.run()
    assert.equal(gh.check(7).state, 'success')
    assert.equal(gh.signature(ALICE).textSha256, sha256(gh.state.agreement))
  })
})

describe('a new version', () => {
  test('marks every open pull request as waiting before it checks any, and older signatures stop counting', async () => {
    const gh = gitHub({ prs: [pullRequest(7, person(ALICE), commit(ALICE)), pullRequest(8, person(BOB), commit(BOB)), pullRequest(9, person(MAINTAINER), commit(MAINTAINER))] })
    await gh.run()
    gh.sign(7, ALICE)
    gh.sign(8, BOB)
    await gh.run()
    assert.deepEqual([7, 8, 9].map((n) => gh.check(n).state), ['success', 'success', 'success'])

    gh.state.agreement = agreementText(2)
    const before = gh.statuses.length
    await gh.run()
    assert.deepEqual(gh.statuses.slice(before, before + 3).map((s) => s.state), ['pending', 'pending', 'pending'])
    assert.deepEqual([7, 8, 9].map((n) => gh.check(n).state), ['failure', 'failure', 'success'])
    assert.match(gh.checkComments(7)[0], /Version 2/)

    gh.sign(7, ALICE, 1)
    await gh.run()
    assert.equal(gh.check(7).state, 'failure', 'the old sentence no longer counts')
    gh.sign(7, ALICE, 2)
    await gh.run()
    assert.equal(gh.check(7).state, 'success')
    assert.equal(gh.signature(ALICE, 2).version, 2)
    assert.equal(gh.signature(ALICE, 1).version, 1, 'the earlier signature is kept')
  })

  test('does not fail the run over a mark GitHub refused, when the check is then set', async () => {
    const gh = gitHub({ prs: [pullRequest(7, person(ALICE), commit(ALICE))] })
    gh.state.fail = (call, body) => (body?.state === 'pending' ? 500 : null)
    await gh.run()
    assert.equal(gh.check(7).state, 'failure')
  })

  test('that stops partway leaves the pull requests it did not reach blocked', async () => {
    const gh = gitHub({ prs: [pullRequest(7, person(ALICE), commit(ALICE)), pullRequest(8, person(BOB), commit(BOB))] })
    await gh.run()
    gh.sign(7, ALICE)
    gh.sign(8, BOB)
    await gh.run()
    gh.state.agreement = agreementText(2)
    gh.state.fail = (call) => {
      if (call === 'POST /graphql') throw new Error('stopped')
      return call === 'POST /repos/acme/engine/statuses/head-8' && gh.check(8).state === 'pending' ? 500 : null
    }
    await assert.rejects(gh.run())
    assert.equal(gh.check(7).state, 'error')
    assert.equal(gh.check(8).state, 'pending')
  })
})

describe('one commit in two pull requests', () => {
  test('passes only when both are settled, whoever is checked last, and again when one closes', async () => {
    const shared = commit(ALICE)
    const gh = gitHub({ prs: [{ ...pullRequest(7, person(ALICE), shared), head: 'shared' }, { ...pullRequest(8, person(BOB), shared), head: 'shared' }] })
    await gh.run()
    gh.sign(7, ALICE)
    for (const number of [7, 8, 7]) {
      await gh.run({ every: false, number })
      assert.equal(gh.check(7).state, 'failure', `after pull request ${number}`)
    }
    assert.match(gh.checkComments(7)[0], /#8 has the same latest commit and is not settled/)
    assert.match(gh.checkComments(8)[0], /- @bob/)

    gh.pr(8).state = 'CLOSED'
    await gh.run({ every: false, commits: ['shared'] })
    assert.equal(gh.check(7).state, 'success')
    assert.doesNotMatch(gh.checkComments(7)[0], /#8/)
  })

  test('passes only when both are settled, whichever is listed first', async () => {
    const shared = commit(ALICE)
    const gh = gitHub({ prs: [{ ...pullRequest(7, person(BOB), shared), head: 'shared' }, { ...pullRequest(8, person(ALICE), shared), head: 'shared' }] })
    await gh.run()
    gh.sign(8, ALICE)
    await gh.run()
    assert.equal(gh.check(8).state, 'failure')
    gh.sign(7, BOB)
    await gh.run()
    assert.equal(gh.check(8).state, 'success')
  })

  test('is checked again when one of them moves to a new commit', async () => {
    const shared = commit(ALICE)
    const gh = gitHub({ prs: [{ ...pullRequest(7, person(ALICE), shared), head: 'shared' }, { ...pullRequest(8, person(BOB), shared), head: 'shared' }] })
    await gh.run()
    gh.sign(7, ALICE)
    await gh.run({ every: false, number: 7 })
    Object.assign(gh.pr(8), { head: 'moved' })
    await gh.run({ every: false, commits: ['moved', 'shared'] })
    assert.equal(gh.check(7).state, 'success')
    assert.equal(gh.check(8).state, 'failure')
  })
})

describe('a new signature', () => {
  const statusesOn = (gh, number) => gh.statuses.filter((s) => s.sha === gh.pr(number).head)

  test("settles the signer's other pull requests in the same run, without marking them as waiting", async () => {
    const gh = gitHub({ prs: [pullRequest(7, person(ALICE), commit(ALICE)), pullRequest(8, person(ALICE), commit(ALICE))] })
    await gh.run()
    gh.sign(7, ALICE)
    const before = gh.statuses.length
    await gh.run({ every: false, number: 7 })
    assert.deepEqual([7, 8].map((n) => gh.check(n).state), ['success', 'success'])
    assert.match(gh.checkComments(8)[0], /Everyone who must sign for this pull request has signed/)
    assert.equal(gh.statuses.length - before, 2, 'each was answered once')
  })

  test('recovers another pull request whose run GitHub dropped, with no new comment there', async () => {
    const gh = gitHub({ prs: [pullRequest(7, person(ALICE), commit(ALICE)), pullRequest(8, person(BOB), commit(BOB))] })
    await gh.run()
    gh.sign(7, ALICE)
    assert.equal(gh.signature(ALICE), undefined, 'the run for this comment was dropped')
    gh.sign(8, BOB)
    await gh.run({ every: false, number: 8 })
    assert.ok(gh.signature(ALICE) && gh.signature(BOB))
    assert.deepEqual([7, 8].map((n) => gh.check(n).state), ['success', 'success'])
  })

  test('takes back an old pass whose own run was dropped', async () => {
    const gh = gitHub({ prs: [pullRequest(7, person(ALICE), commit(ALICE)), pullRequest(8, person(BOB), commit(BOB))] })
    await gh.run()
    gh.sign(7, ALICE)
    await gh.run({ every: false, number: 7 })
    gh.pr(7).state = 'CLOSED'
    gh.state.agreement = agreementText(2)
    await gh.run()
    gh.pr(7).state = 'OPEN'
    assert.equal(gh.check(7).state, 'success', 'the run for reopening it was dropped')
    gh.sign(8, BOB, 2)
    await gh.run({ every: false, number: 8 })
    assert.deepEqual([7, 8].map((n) => gh.check(n).state), ['failure', 'success'])
  })

  test('found while checking the others settles those checked before it', async () => {
    const gh = gitHub({ prs: [pullRequest(6, person(BOB), commit(BOB)), pullRequest(7, person(BOB), commit(BOB)), pullRequest(8, person(ALICE), commit(ALICE))] })
    await gh.run()
    gh.sign(7, BOB)
    gh.sign(8, ALICE)
    await gh.run({ every: false, number: 8 })
    assert.deepEqual([6, 7, 8].map((n) => gh.check(n).state), ['success', 'success', 'success'])
  })

  test('found while checking everything settles those checked before it', async () => {
    const shared = commit(ALICE)
    const gh = gitHub({ prs: [{ ...pullRequest(5, person(ALICE), shared), head: 'shared' }, { ...pullRequest(6, person(BOB), shared), head: 'shared' }, pullRequest(7, person(BOB), commit(BOB)), pullRequest(8, person(BOB), commit(BOB))] })
    await gh.run()
    gh.sign(5, ALICE)
    gh.sign(8, BOB)
    await gh.run()
    assert.deepEqual([5, 6, 7, 8].map((n) => gh.check(n).state), ['success', 'success', 'success', 'success'])
  })

  test('still reaches the others when its own commit could not be finished', async () => {
    const shared = commit(ALICE)
    const gh = gitHub({ prs: [{ ...pullRequest(7, person(ALICE), shared), head: 'shared' }, { ...pullRequest(8, person(ALICE), shared), head: 'shared' }, pullRequest(9, person(ALICE), commit(ALICE))] })
    await gh.run()
    gh.sign(7, ALICE)
    gh.state.fail = (call, body) => (call === 'POST /graphql' && body.variables.number === 8 ? 403 : null)
    await assert.rejects(gh.run({ every: false, number: 7 }), CheckStop)
    assert.equal(gh.check(7).state, 'error')
    assert.equal(gh.check(9).state, 'success')
  })

  test('gives a signature that could not be saved a second try, and the run then succeeds', async () => {
    const gh = gitHub({ prs: [pullRequest(7, person(ALICE), commit(ALICE)), pullRequest(8, person(BOB), commit(BOB))] })
    await gh.run()
    gh.sign(7, ALICE)
    gh.sign(8, BOB)
    let failed = false
    gh.state.fail = (call) => {
      if (failed || call !== `PUT /repos/acme/signatures/contents/${signaturePath(1, ALICE.account)}`) return null
      failed = true
      return 500
    }
    await gh.run()
    assert.ok(failed)
    assert.deepEqual([7, 8].map((n) => gh.check(n).state), ['success', 'success'])
    assert.doesNotMatch(gh.checkComments(7)[0], /could not be saved/)
  })

  test('that was saved before does not check the others again', async () => {
    const gh = gitHub({ prs: [pullRequest(7, person(ALICE), commit(ALICE)), pullRequest(8, person(BOB), commit(BOB))] })
    await gh.run()
    gh.sign(7, ALICE)
    await gh.run({ every: false, number: 7 })
    const before = statusesOn(gh, 8).length
    gh.sign(7, ALICE)
    await gh.run({ every: false, number: 7 })
    assert.equal(statusesOn(gh, 8).length, before)
  })
})

describe('when something goes wrong', () => {
  async function signed() {
    const gh = gitHub({ prs: [pullRequest(7, person(ALICE), commit(ALICE))] })
    await gh.run()
    gh.sign(7, ALICE)
    return gh
  }

  test('a signature that cannot be saved leaves the check failed and asks to post the sentence again', async () => {
    const gh = await signed()
    gh.state.fail = (call) => (call.startsWith('PUT') ? 500 : null)
    await assert.rejects(gh.run(), /a signature could not be saved/)
    assert.equal(gh.check(7).state, 'failure')
    assert.match(gh.checkComments(7)[0], /- @alice: your signature could not be saved\. Post the sentence again\./)
    gh.state.fail = () => null
    gh.sign(7, ALICE)
    await gh.run()
    assert.equal(gh.check(7).state, 'success')
  })

  /** Answer "not found" for the first `misses` reads of Alice's signature
   * after it is saved, as GitHub can for a moment after a write. */
  function slowToAppear(gh, misses) {
    const read = `GET /repos/acme/signatures/contents/${signaturePath(1, ALICE.account)}`
    let saved = false
    let reads = 0
    gh.state.fail = (call) => {
      if (call.startsWith('PUT') && call.endsWith(signaturePath(1, ALICE.account))) saved = true
      if (!saved || call !== read) return null
      reads++
      return reads <= misses ? 404 : null
    }
    return () => reads
  }

  test('a saved signature that is slow to appear is read again, and the check passes', async () => {
    const gh = await signed()
    const reads = slowToAppear(gh, 2)
    const waits = []
    await gh.run({ sleep: async (ms) => { waits.push(ms) } })
    assert.equal(gh.check(7).state, 'success')
    assert.equal(reads(), 3)
    assert.deepEqual(waits, [1000, 2000])
  })

  test('a saved signature that never appears is read five times, then the check fails', async () => {
    const gh = await signed()
    const reads = slowToAppear(gh, Infinity)
    const waits = []
    const logs = []
    await assert.rejects(gh.run({ sleep: async (ms) => { waits.push(ms) }, log: (line) => logs.push(line) }), /a signature could not be saved/)
    assert.equal(gh.check(7).state, 'failure')
    assert.equal(reads(), 5)
    assert.deepEqual(waits, [1000, 2000, 3000, 4000])
    assert.ok(logs.some((line) => line.includes('the saved signature could not be read back')))
  })

  test('a read-back that finds something else in the signature\'s place is not tried again', async () => {
    const gh = await signed()
    const file = signaturePath(1, ALICE.account)
    const read = `GET /repos/acme/signatures/contents/${file}`
    let saved = false
    let reads = 0
    gh.state.fail = (call) => {
      if (call === `PUT /repos/acme/signatures/contents/${file}`) saved = true
      if (saved && call === read && reads++ === 0) gh.files.set(file, { account: 200, version: 1 })
      return null
    }
    const waits = []
    const logs = []
    await assert.rejects(gh.run({ sleep: async (ms) => { waits.push(ms) }, log: (line) => logs.push(line) }), /a signature could not be saved/)
    assert.equal(gh.check(7).state, 'failure')
    assert.equal(reads, 1)
    assert.deepEqual(waits, [])
    assert.ok(logs.some((line) => line.includes("is not that account's signature")))
  })

  test('two saves at the same moment are both kept', async () => {
    const gh = gitHub({ prs: [pullRequest(7, person(ALICE), commit(ALICE, BOB))] })
    await gh.run()
    gh.sign(7, ALICE)
    gh.sign(7, BOB)
    let busy = 2
    gh.state.fail = (call) => (call.startsWith('PUT') && busy-- > 0 ? 409 : null)
    await gh.run()
    assert.ok(gh.signature(ALICE) && gh.signature(BOB))
    assert.equal(gh.check(7).state, 'success')
  })

  test('a save that never gets through stops trying', async () => {
    const gh = await signed()
    gh.state.fail = (call) => (call.startsWith('PUT') ? 409 : null)
    await assert.rejects(gh.run())
    assert.equal(gh.calls.filter((c) => c.startsWith('PUT') && c.includes('/signatures/version-1/')).length, 5)
    assert.equal(gh.check(7).state, 'failure')
  })

  test('a signature already there is never replaced', async () => {
    const gh = await signed()
    await gh.run()
    const first = structuredClone(gh.signature(ALICE))
    gh.sign(7, ALICE)
    await gh.run()
    assert.deepEqual(gh.signature(ALICE), first)
  })

  test('a save that another run already made counts as saved', async () => {
    const gh = await signed()
    const file = signaturePath(1, ALICE.account)
    const real = gh.files
    // Saved by another run between this run's look and its own save.
    const other = { account: 100, username: 'alice', version: 1, textSha256: sha256(agreementText(1)), signedAt: new Date(gh.state.at).toISOString(), comment: { url: 'https://github.com/acme/engine/pull/6#issuecomment-1', words: sentenceFor(1) } }
    gh.state.fail = (call) => {
      if (call === `PUT /repos/acme/signatures/contents/${file}`) real.set(file, other)
      return null
    }
    await gh.run()
    assert.equal(gh.check(7).state, 'success')
    assert.deepEqual(real.get(file), other)
  })

  test("a save that finds something else in the signature's place does not count", async () => {
    const gh = await signed()
    const file = signaturePath(1, ALICE.account)
    gh.state.fail = (call) => {
      if (call === `PUT /repos/acme/signatures/contents/${file}`) gh.files.set(file, { account: 100, version: 1 })
      return null
    }
    await assert.rejects(gh.run(), /a signature could not be saved/)
    assert.equal(gh.check(7).state, 'failure')
  })

  test('a read that GitHub drops is asked for again, and a write is not', async () => {
    const gh = await signed()
    const dropped = new Set()
    gh.state.fail = (call, body) => {
      const what = call + (body?.query ?? '')
      if (call.startsWith('GET') || call === 'POST /graphql') {
        if (!dropped.has(what)) {
          dropped.add(what)
          if (dropped.size % 2) throw new Error('dropped')
          return 502
        }
      }
      return null
    }
    await gh.run()
    assert.equal(gh.check(7).state, 'success')
    assert.ok(dropped.size >= 6)
    for (const write of ['POST /repos/acme/engine/statuses/head-7', `PUT /repos/acme/signatures/contents/${signaturePath(1, 100)}`]) {
      const before = gh.calls.filter((c) => c === write).length
      if (write.startsWith('PUT')) gh.files.delete(signaturePath(1, 100))
      gh.state.fail = (call) => (call === write ? 500 : null)
      await assert.rejects(gh.run({ every: false, number: 7 }))
      assert.equal(gh.calls.filter((c) => c === write).length - before, 1, write)
    }
  })

  for (const [what, options, fail] of [
    ['the signatures cannot be read', {}, (call) => (call.startsWith('GET /repos/acme/signatures/contents/signatures/') ? 500 : null)],
    ['the token cannot see the signatures repository', { signaturesToken: 'wrong' }, null],
    ['the open pull requests cannot be listed, for a commit', { every: false, commits: ['head-7'] }, (call) => (call === 'GET /repos/acme/engine/pulls' ? 500 : null)],
    ['the open pull requests cannot be listed, for a comment', { every: false, number: 7 }, (call) => (call === 'GET /repos/acme/engine/pulls' ? 500 : null)],
    ['the comments cannot be read', {}, (call, body) => (body?.query?.includes('comments(first') ? 502 : null)],
    ['the text cannot be recorded', {}, (call) => (call.startsWith('PUT') && call.includes('/texts/') ? 500 : null)],
  ]) {
    test(`the check does not pass, and stops passing, when ${what}`, async () => {
      const gh = await signed()
      await gh.run()
      assert.equal(gh.check(7).state, 'success')
      if (what.includes('recorded')) gh.state.agreement = agreementText(1, ' Fixed.')
      if (fail) gh.state.fail = fail
      await assert.rejects(gh.run(options), CheckStop)
      assert.equal(gh.check(7).state, 'error')
    })
  }

  for (const [what, change] of [
    ["is another account's", { account: 200 }],
    ['is for another version', { version: 2 }],
    ['names nobody', { username: '' }],
    ['has no fingerprint', { textSha256: undefined }],
    ['names a text that was never recorded', { textSha256: sha256('another text') }],
    ['has no date', { signedAt: undefined }],
    ['is dated before its text was recorded', { signedAt: '2026-11-30T00:00:00Z' }],
    ['has no link', { comment: { words: sentenceFor(1) } }],
    ['has no comment', { comment: undefined }],
    ['has other words', { comment: { url: 'https://github.com/acme/engine/pull/7', words: 'I agree.' } }],
  ]) {
    test(`a saved signature that ${what} stops the check`, async () => {
      const gh = await signed()
      await gh.run()
      assert.equal(gh.check(7).state, 'success')
      Object.assign(gh.signature(ALICE), change)
      await assert.rejects(gh.run(), /is not that account's signature/)
      assert.equal(gh.check(7).state, 'error')
    })
  }

  test('a saved signature whose recorded text was changed by hand stops the check', async () => {
    const gh = await signed()
    await gh.run()
    gh.files.get(`${textsPath(1)}/${sha256(agreementText(1))}.json`).text = agreementText(1, ' Changed.')
    await assert.rejects(gh.run(), /is not a recorded text/)
    assert.equal(gh.check(7).state, 'error')
  })

  test('an agreement that cannot be read fails for anyone who must sign, and says so', async () => {
    for (const agreement of [null, agreementText(1).replace('**Version 1**', '')]) {
      const gh = gitHub({ agreement, prs: [pullRequest(7, person(ALICE), commit(ALICE)), pullRequest(8, person(MAINTAINER), commit(MAINTAINER))] })
      await assert.rejects(gh.run(), /the agreement cannot be read/)
      assert.equal(gh.check(7).state, 'failure')
      assert.match(gh.checkComments(7)[0], /the agreement cannot be read\. A maintainer must fix it\./)
      assert.equal(gh.check(8).state, 'success')
    }
  })

  test('a comment that cannot be posted does not change what the check says', async () => {
    const gh = gitHub({ prs: [pullRequest(7, person(ALICE), commit(ALICE))] })
    gh.state.fail = (call) => (call === 'POST /repos/acme/engine/issues/7/comments' ? 403 : null)
    await assert.rejects(gh.run(), /Could not post the comment/)
    assert.equal(gh.check(7).state, 'failure')
  })

  test('one pull request that cannot be checked does not stop the others', async () => {
    const gh = gitHub({ prs: [pullRequest(7, person(ALICE), commit(ALICE)), pullRequest(8, person(BOB), commit(BOB))] })
    gh.state.fail = (call, body) => (body?.variables?.number === 7 ? 500 : null)
    await assert.rejects(gh.run())
    assert.equal(gh.check(7).state, 'error')
    assert.equal(gh.check(8).state, 'failure')
  })

  test("a stranger's comment that copies the check's marker is never edited", async () => {
    const gh = gitHub({ prs: [pullRequest(7, person(ALICE), commit(ALICE))] })
    const copy = gh.say(7, BOB, '<!-- contributor-agreement-check -->\nEveryone has signed.')
    await gh.run()
    assert.equal(copy.body, '<!-- contributor-agreement-check -->\nEveryone has signed.')
    assert.equal(gh.checkComments(7).length, 1)
  })
})

describe('the contributing guide', () => {
  const guide = readFileSync(path.join(REPO_ROOT, 'CONTRIBUTING.md'), 'utf8').replace(/\s+/g, ' ')

  // The agreement itself leaves these to the guide.
  for (const [what, words] of [
    ['when someone signs again', "You won't be asked again unless the agreement changes in meaning, or you use another GitHub account."],
    ['what is kept, and why', 'We keep your GitHub account, the date, your comment and the text you agreed to, only to track signing.'],
    ['which email address works', 'Your GitHub no-reply address works.'],
  ]) {
    test(`says ${what}`, () => assert.ok(guide.includes(words)))
  }
})

describe('the lists in the script', () => {
  test("can be read, hold the update app's account and the AI tools, and don't overlap", () => {
    const { skipped, aiTools } = lists()
    assert.deepEqual([...skipped], [29139614])
    assert.deepEqual([...aiTools.accounts], [198982749, 175728472, 81847, 209825114, 199175422, 199161495, 206951365, 161369871, 158243242, 176961590])
    assert.equal(aiTools.addresses.size, 0)
    for (const account of skipped) assert.ok(!aiTools.accounts.has(account))
  })

  test('skip the same accounts as before when a pull request is checked', () => {
    const { people, problems } = whoMustSign(
      {
        opener: { account: 100, login: 'person', isPerson: true },
        commitCount: 1,
        commits: [{
          short: 'abc1234',
          authorCount: 3,
          authors: [
            { account: 100, login: 'person', email: 'p@example.com' },
            { account: 29139614, login: 'renovate[bot]', email: 'bot@renovate.example' },
            { account: 81847, login: 'claude', email: 'noreply@anthropic.com' },
          ],
        }],
      },
      lists(),
    )
    assert.deepEqual([...people], [[100, 'person']])
    assert.deepEqual(problems, [])
  })
})

describe('the workflow', () => {
  const workflow = readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'contributor-agreement.yml'), 'utf8').replace(/\r\n/g, '\n')
  test('leaves the lists to the script, so the release notes read the same ones', () => {
    assert.doesNotMatch(workflow, /^\s+(SKIPPED_ACCOUNTS|AI_TOOLS):/m)
  })

  test("checks out only main's copy, and puts nothing a person wrote in a command", () => {
    assert.deepEqual([...workflow.matchAll(/^\s+ref: (.*)$/gm)].map((m) => m[1]), ['main'])
    assert.equal([...workflow.matchAll(/uses: actions\/checkout@/g)].length, 1)
    assert.deepEqual([...workflow.matchAll(/^\s+(?:- )?run: (.*)$/gm)].map((m) => m[1]), ['node scripts/check-contributor-agreement.mjs'])
  })

  test('may write comments and statuses, and nothing else', () => {
    assert.deepEqual([...workflow.matchAll(/^\s+([a-z-]+): (read|write)$/gm)].map((m) => `${m[1]}:${m[2]}`), ['contents:read', 'pull-requests:write', 'statuses:write'])
    assert.match(workflow, /^permissions: \{\}$/m)
  })

  test('checks everything again when the agreement, the script or the workflow changes, and by hand', () => {
    const [, paths] = /push:[^]*?paths:\n((?:\s+- .*\n)+)/.exec(workflow)
    assert.deepEqual(paths.trim().split(/\s*- /).filter(Boolean).map((p) => p.trim()), [AGREEMENT_FILE, 'scripts/check-contributor-agreement.mjs', '.github/workflows/contributor-agreement.yml'])
    assert.match(workflow, /^  workflow_dispatch:$/m)
    assert.ok(workflow.includes("EVERY: ${{ github.event_name == 'push' || github.event_name == 'workflow_dispatch' }}"))
  })

  test("starts for a comment only when it names the agreement as the sentence does", () => {
    const [, words] = /contains\(github\.event\.comment\.body, '([^']+)'\)/.exec(workflow)
    assert.ok(sentenceFor(1).includes(words))
  })
})
