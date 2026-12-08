#!/usr/bin/env node
/**
 * The "Contributor agreement" check: a pull request merges only after
 * everyone whose work is in it has signed CONTRIBUTOR-AGREEMENT.md. Run by
 * the "Contributor agreement" workflow, which says when, and what each
 * setting here is.
 *
 * The rules:
 * - Every author and co-author of every commit must sign, matched by GitHub
 *   account number, and so must the person who opened the pull request.
 *   Anyone can put someone else's email address on a commit; only the
 *   opener's account is proven by GitHub.
 * - The accounts in SKIPPED_ACCOUNTS below don't sign. They are bots that
 *   can't, such as the app that sends dependency updates; everyone else
 *   signs, the maintainers included. An AI tool in AI_TOOLS below is
 *   skipped as an author, but a commit still needs a person, and a person
 *   must open the pull request. The release notes leave out the same
 *   accounts when they thank contributors (`release-notes.mjs`), so the two
 *   lists live here, in one place.
 * - A signature is a comment holding exactly the agreement's own sentence,
 *   from someone who must sign that pull request. An edited comment doesn't
 *   count, since a maintainer can edit anyone's.
 * - The agreement's text is recorded the first time it is seen on `main`, and
 *   a comment counts only from then on, so nobody can sign a text that isn't
 *   published yet. A commit's date would not do: a commit can be made long
 *   before it is merged.
 * - Each signature and each text is its own file in the signatures
 *   repository, created once and never changed, so nothing overwrites one. A
 *   signature is saved before the check passes.
 * - GitHub keeps the check's answer on a commit, not on a pull request. So
 *   open pull requests with the same latest commit share one answer, and it
 *   passes only when all of them are settled.
 *
 * Each run looks at whole pull requests, not only at what started it. One that
 * saves a new signature then checks every open pull request, since the signer
 * may be waited for on another. So a pull request whose own run GitHub dropped
 * is checked at its next event, at the next new signature on any pull request,
 * or when someone starts the workflow by hand.
 *
 * It fails closed: anything it can't read, match or save leaves the check
 * failed. It talks only to GitHub's API, and never checks out or runs a pull
 * request's code. Everything it reads from one (names, addresses, comments)
 * is treated as text from a stranger.
 *
 * Node built-ins only, so it runs with no install.
 */
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'

/** The name branch protection requires. Renaming it here alone would leave
 * every pull request waiting for a check that never comes. */
export const CHECK_NAME = 'Contributor agreement'
export const AGREEMENT_FILE = 'CONTRIBUTOR-AGREEMENT.md'
const BASE = 'main'

/** Marks the check's one comment, so a later run edits it. */
const MARKER = '<!-- contributor-agreement-check -->'

/** GitHub lists at most 250 of a pull request's commits, so at that size some
 * could be out of sight. */
const MAX_COMMITS = 250

/** Bots that can't sign, one to a line: the account number, then a note on
 * which bot it is. People are never listed: everyone signs, the maintainers
 * included. `gh api users/<username> --jq .id` prints a number. Changing
 * this file checks every open pull request again. */
export const SKIPPED_ACCOUNTS = `
29139614   Renovate, which sends the dependency updates
`

/** AI tools that may be named as a co-author, one to a line: the account
 * number, or the email address for a tool with no account, then a note on
 * which tool it is. A tool missing from here blocks the pull requests that
 * name it. */
export const AI_TOOLS = `
198982749  Copilot
175728472  Copilot Autofix
81847      Claude
209825114  Claude's app
199175422  Codex's app
199161495  Cursor
206951365  Cursor's app
161369871  Jules
158243242  Devin
176961590  Gemini Code Assist
`

/** A reason the check can't be decided. Its message is written for the person
 * reading the run's log. */
export class CheckStop extends Error {}

/** The agreement's file can't be used: no version, or no sentence that names it. */
export class AgreementUnreadable extends Error {}

/**
 * The version, the signing sentence and the fingerprint of an agreement file.
 *
 * The file is the one place that holds the sentence. The fingerprint is the
 * SHA-256 of the file's bytes as git stores them, so it names the exact text
 * even when a spelling fix keeps the version number.
 */
export function readAgreement(bytes) {
  const whole = bytes.toString('utf8')
  // A recorded text must give back the same fingerprint.
  if (!Buffer.from(whole).equals(bytes)) throw new AgreementUnreadable(`${AGREEMENT_FILE} must be UTF-8.`)
  const text = whole.replace(/\r\n/g, '\n')
  const versions = [...text.matchAll(/^\*\*Version (\d+)\*\*$/gm)]
  if (versions.length !== 1) throw new AgreementUnreadable(`${AGREEMENT_FILE} must have exactly one line reading "**Version N**".`)
  const version = Number(versions[0][1])
  const blocks = [...text.matchAll(/^```[a-z]*\n([\s\S]*?)\n```$/gm)]
  const sentence = blocks.length === 1 ? blocks[0][1].trim() : ''
  if (sentence.includes('\n') || !new RegExp(`OttoTester Contributor Agreement, Version ${version}\\b`).test(sentence)) {
    throw new AgreementUnreadable(`${AGREEMENT_FILE} must have exactly one code block, holding one line that names "OttoTester Contributor Agreement, Version ${version}".`)
  }
  return { version, sentence, text: whole, textSha256: createHash('sha256').update(bytes).digest('hex') }
}

/** The entries of a workflow list: the first word of each line. The rest of
 * the line says who it is. */
function listEntries(raw) {
  return String(raw ?? '').split('\n').map((line) => line.trim().split(/\s+/)[0]).filter(Boolean)
}

/** The accounts that skip signing, by account number. A username can change
 * hands, so one is refused rather than matched. */
export function parseSkippedAccounts(raw) {
  return new Set(listEntries(raw).map((entry) => {
    if (!/^\d+$/.test(entry)) throw new CheckStop(`SKIPPED_ACCOUNTS takes account numbers. It has "${entry}".`)
    return Number(entry)
  }))
}

/** The AI tools, by account number, or by email address for a tool with no account. */
export function parseAiTools(raw) {
  const accounts = new Set()
  const addresses = new Set()
  for (const entry of listEntries(raw)) {
    if (/^\d+$/.test(entry)) accounts.add(Number(entry))
    else if (/^[^@\s]+@[^@\s]+$/.test(entry)) addresses.add(entry.toLowerCase())
    else throw new CheckStop(`AI_TOOLS takes account numbers and email addresses. It has "${entry}".`)
  }
  return { accounts, addresses }
}

/** Both lists, read. */
export function lists() {
  return { skipped: parseSkippedAccounts(SKIPPED_ACCOUNTS), aiTools: parseAiTools(AI_TOOLS) }
}

/**
 * What one commit author is, matched by account number (or email address,
 * for an AI tool with no account): `skipped` (a listed bot), `ai` (a listed
 * AI tool), `unknown` (no GitHub account), `app` (an app not listed), or
 * `person`.
 */
export function authorKind(author, { skipped, aiTools }) {
  if (skipped.has(author.account)) return 'skipped'
  if (aiTools.accounts.has(author.account) || aiTools.addresses.has(author.email.toLowerCase())) return 'ai'
  if (!author.account) return 'unknown'
  // No person's username can hold a bracket, so this is always an app.
  if (author.login.endsWith('[bot]')) return 'app'
  return 'person'
}

/**
 * Who must sign a pull request, and what stops that from being settled.
 *
 * Returns `people` (account number to username) and `problems`, each a line
 * for the comment. A problem fails the check even when everyone has signed.
 */
export function whoMustSign({ opener, commits, commitCount }, { skipped, aiTools }) {
  const people = new Map()
  const problems = []

  if (commitCount >= MAX_COMMITS || commits.length !== commitCount) {
    problems.push(`This pull request has too many commits to check. Squash it to fewer than ${MAX_COMMITS}.`)
  }

  if (!opener) problems.push('The account that opened this pull request no longer exists. Someone else must open it.')
  else if (!skipped.has(opener.account)) {
    if (opener.isPerson && !aiTools.accounts.has(opener.account)) people.set(opener.account, opener.login)
    else problems.push('An app or an AI tool opened this pull request. A person must open it.')
  }

  for (const commit of commits) {
    const name = `Commit \`${commit.short}\``
    if (commit.authors.length === 0 || commit.authors.length !== commit.authorCount) {
      problems.push(`${name} has authors that can't be read. Commit it again with fewer co-authors.`)
    }
    let hasPerson = false
    for (const [i, author] of commit.authors.entries()) {
      const kind = authorKind(author, { skipped, aiTools })
      if (kind === 'ai') continue
      // Someone, even if an unknown one or an app; the problems below already fail the check.
      hasPerson = true
      if (kind === 'unknown') {
        problems.push(`${name} has ${i === 0 ? 'an author' : 'a co-author'} whose email address isn't linked to a GitHub account. Use an email address linked to your GitHub account, such as your GitHub no-reply address.`)
      } else if (kind === 'app') {
        problems.push(`${name} has an app as ${i === 0 ? 'its author' : 'a co-author'}, and an app can't sign. Commit it again as a person.`)
      } else if (kind === 'person') {
        people.set(author.account, author.login)
      }
    }
    if (!hasPerson && commit.authors.length > 0) {
      problems.push(`${name} names only an AI tool as its author. Add a person as its author.`)
    }
  }
  return { people, problems: [...new Set(problems)] }
}

/** A username as the comment names it: a mention, so GitHub tells the person.
 * Anything that isn't shaped like a username is shown as plain code. */
function mention(login) {
  return /^[A-Za-z0-9_-]+$/.test(login) ? `@${login}` : `\`${login.replaceAll('`', '')}\``
}

/** The check's one comment. */
export function commentBody({ repo, agreement, unreadable, unsigned, notSaved, problems, waitingOn }) {
  const lines = [MARKER]
  if (unsigned.length === 0 && problems.length === 0) {
    lines.push(agreement
      ? `Everyone who must sign for this pull request has signed the OttoTester Contributor Agreement, Version ${agreement.version}. Thank you.`
      : 'This pull request needs no signature on the OttoTester Contributor Agreement.')
    if (waitingOn.length > 0) {
      lines.push('', `${waitingOn.map((n) => `#${n}`).join(' and ')} has the same latest commit and is not settled, so the check fails for both until it is settled or closed.`)
    }
    return lines.join('\n')
  }
  if (unsigned.length > 0 && agreement) {
    const link = `https://github.com/${repo}/blob/${BASE}/${AGREEMENT_FILE}`
    lines.push(
      `Thank you for this pull request. Before it can merge, everyone below must sign the [OttoTester Contributor Agreement, Version ${agreement.version}](${link}).`,
      '',
      'Still to sign:',
      ...unsigned.map((login) => `- ${mention(login)}`),
      '',
      'To sign, read the agreement, then post this as a new comment on this pull request, exactly as written:',
      '',
      '```text',
      agreement.sentence,
      '```',
      '',
      "You only do this once, unless the agreement changes. Don't edit the comment afterward. An edited comment doesn't count.",
    )
  }
  if (unsigned.length > 0 && unreadable) {
    lines.push('Before this can merge, its authors must sign the OttoTester Contributor Agreement, but the agreement cannot be read. A maintainer must fix it.')
  }
  if (notSaved.length > 0) {
    lines.push('', ...notSaved.map((login) => `- ${mention(login)}: your signature could not be saved. Post the sentence again.`))
  }
  if (problems.length > 0) {
    lines.push('', 'This must be fixed before it can merge:', ...problems.map((p) => `- ${p}`), '', "Pushing a commit, or editing this pull request's description, runs the check again.")
  }
  return lines.join('\n')
}

/** Where things live in the signatures repository. */
export const signaturePath = (version, account) => `signatures/version-${version}/${account}.json`
export const textsPath = (version) => `texts/version-${version}`

/** The fields GitHub is asked for about a pull request's opener and a
 * commit's authors, and how its answer is read. Shared with the release
 * notes, which thank the same people this check asks to sign. */
export const OPENER_FIELDS = 'author{__typename login ... on User{databaseId} ... on Bot{databaseId}}'
export const AUTHORS_FIELDS = 'authors(first:100){totalCount nodes{email user{login databaseId}}}'

/** A pull request's opener from GitHub's answer, or null when its account
 * is gone. */
export function readOpener(author) {
  return author && { account: author.databaseId, login: author.login, isPerson: author.__typename === 'User' }
}

/** A commit from GitHub's answer: its short id and its authors. */
export function readCommit(commit) {
  return {
    short: commit.abbreviatedOid,
    authorCount: commit.authors.totalCount,
    authors: commit.authors.nodes.map((a) => ({ email: a.email ?? '', account: a.user?.databaseId ?? null, login: a.user?.login ?? '' })),
  }
}

const COMMITS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){
  state baseRefName headRefOid
  ${OPENER_FIELDS}
  commits(first:100,after:$after){totalCount pageInfo{hasNextPage endCursor} nodes{commit{abbreviatedOid ${AUTHORS_FIELDS}}}}
}}}`

const COMMENTS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){
  comments(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{databaseId url body createdAt lastEditedAt viewerDidAuthor author{__typename login ... on User{databaseId}}}}
}}}`

/** Ask for a file's own bytes rather than GitHub's JSON about it. */
const RAW = 'application/vnd.github.raw+json'

/** GitHub's API for one repository and its signatures repository. */
function client({ repo, token, signaturesRepo, signaturesToken, fetchImpl, sleep }) {
  const api = 'https://api.github.com'
  const [owner, name] = repo.split('/')

  async function send(method, path, { body, accept = 'application/vnd.github+json', auth = token } = {}) {
    const ask = () => fetchImpl(`${api}${path}`, {
      method,
      headers: { Authorization: `Bearer ${auth}`, Accept: accept, 'X-GitHub-Api-Version': '2022-11-28' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    // A read that GitHub dropped is worth asking for again. A write isn't: it
    // may have landed.
    const isRead = method === 'GET' || path === '/graphql'
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await ask()
        if (res.status < 500 || !isRead || attempt === 3) return res
      } catch (err) {
        if (!isRead || attempt === 3) throw err
      }
      await sleep(attempt * 1000)
    }
  }

  async function need(method, path, options, what) {
    const res = await send(method, path, options)
    if (!res.ok) throw new CheckStop(`Could not ${what} (GitHub answered ${res.status}).`)
    return res
  }

  async function graphql(query, variables, what) {
    const res = await need('POST', '/graphql', { body: { query, variables: { owner, name, ...variables } } }, what)
    const { data, errors } = await res.json()
    const pullRequest = data?.repository?.pullRequest
    if (errors?.length || !pullRequest) throw new CheckStop(`Could not ${what} (${errors?.[0]?.message ?? 'no pull request in the answer'}).`)
    return pullRequest
  }

  async function pullRequest(number) {
    const commits = []
    let first
    let after = null
    do {
      const page = await graphql(COMMITS_QUERY, { number, after }, "read the pull request's commits")
      first ??= page
      for (const { commit } of page.commits.nodes) commits.push(readCommit(commit))
      after = page.commits.pageInfo.hasNextPage ? page.commits.pageInfo.endCursor : null
    } while (after)
    return {
      open: first.state === 'OPEN' && first.baseRefName === BASE,
      // The first page's, so a commit pushed while reading is checked by its own run.
      head: first.headRefOid,
      opener: readOpener(first.author),
      commits,
      commitCount: first.commits.totalCount,
    }
  }

  async function comments(number) {
    const out = []
    let after = null
    do {
      const page = (await graphql(COMMENTS_QUERY, { number, after }, "read the pull request's comments")).comments
      for (const c of page.nodes) {
        out.push({
          id: c.databaseId,
          url: c.url,
          body: c.body,
          postedAt: c.createdAt,
          edited: c.lastEditedAt !== null,
          own: c.viewerDidAuthor,
          account: c.author?.__typename === 'User' ? c.author.databaseId : null,
          login: c.author?.login ?? '',
        })
      }
      after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null
    } while (after)
    return out
  }

  /** Every open pull request for `main`, with its latest commit. */
  async function openPullRequests() {
    const out = []
    for (let page = 1; ; page++) {
      const rows = await (await need('GET', `/repos/${repo}/pulls?state=open&base=${BASE}&per_page=100&page=${page}`, {}, 'list the open pull requests')).json()
      out.push(...rows.map((pr) => ({ number: pr.number, head: pr.head.sha })))
      if (rows.length < 100) return out
    }
  }

  let current
  /** The agreement on `main` now, and when it was seen there by GitHub's
   * clock, the one comments are dated by. */
  async function agreement() {
    if (!current) {
      const res = await send('GET', `/repos/${repo}/contents/${AGREEMENT_FILE}?ref=${BASE}`, { accept: RAW })
      if (res.status === 404) throw new AgreementUnreadable(`${AGREEMENT_FILE} is not on ${BASE}.`)
      if (!res.ok) throw new CheckStop(`Could not read ${AGREEMENT_FILE} (GitHub answered ${res.status}).`)
      const seenAt = new Date(res.headers.get('date') ?? Date.now()).toISOString()
      current = { ...readAgreement(Buffer.from(await res.arrayBuffer())), seenAt }
    }
    return current
  }

  let reachable
  /** A file in the signatures repository, or null when there is none. GitHub
   * answers 404 both for a missing file and for a repository the token can't
   * see, so the repository is checked first: a lost token must not look like
   * nobody having signed. */
  async function savedFile(path, accept = RAW) {
    reachable ??= need('GET', `/repos/${signaturesRepo}`, { auth: signaturesToken }, 'reach the signatures repository')
    await reachable
    const res = await send('GET', `/repos/${signaturesRepo}/contents/${path}`, { accept, auth: signaturesToken })
    if (res.status === 404) return null
    if (!res.ok) throw new CheckStop(`Could not read ${path} in the signatures repository (GitHub answered ${res.status}).`)
    return JSON.parse(Buffer.from(await res.arrayBuffer()).toString('utf8'))
  }

  /** Create a file in the signatures repository. One that is already there is
   * left as it is. GitHub answers 422 for that, and 409 when another save
   * lands at the same moment, which is worth trying again. */
  async function createFile(path, content, message) {
    const body = { message, content: Buffer.from(`${JSON.stringify(content, null, 2)}\n`).toString('base64') }
    for (let attempt = 1; ; attempt++) {
      const res = await send('PUT', `/repos/${signaturesRepo}/contents/${path}`, { body, auth: signaturesToken })
      if (res.status === 201) return
      if (res.status === 422 && await savedFile(path)) return
      if (res.status !== 409 || attempt === 5) throw new CheckStop(`Could not save ${path} in the signatures repository (GitHub answered ${res.status}).`)
      await sleep(attempt * 1000)
    }
  }

  /** Whether this account has signed this version. A file that is half written,
   * or that doesn't fit its name or the text it names, stops the check rather
   * than passing it. Other edits by hand aren't noticed: whoever can write to
   * the signatures repository is trusted. */
  async function hasSigned(version, account) {
    const path = signaturePath(version, account)
    const saved = await savedFile(path)
    if (!saved) return false
    const { textSha256, signedAt, comment, username } = saved
    const isWhole = saved.account === account && saved.version === version && Boolean(username) && Boolean(comment?.url)
      && !Number.isNaN(Date.parse(signedAt))
    const text = isWhole ? await recordedText(version, `${textSha256}.json`) : null
    if (!text || text.recorded > Date.parse(signedAt) || !isSentence(comment.words, text.sentence)) throw new CheckStop(`${path} is not that account's signature.`)
    return true
  }

  /** Save a signature, then read it back to confirm it. Right after a save,
   * GitHub can still answer "not found" for the new file for a moment, so a
   * read that finds nothing is tried again, up to five reads in all, waiting
   * a little longer each time. These are separate from `send`'s own retries of
   * a dropped read. A file that is there but isn't this signature stops at
   * once: `hasSigned` throws for it, and waiting won't change it. */
  async function saveSignature(signature) {
    await createFile(signaturePath(signature.version, signature.account), signature, `Version ${signature.version}: account ${signature.account}`)
    for (let attempt = 1; ; attempt++) {
      if (await hasSigned(signature.version, signature.account)) return
      if (attempt === 5) throw new CheckStop('the saved signature could not be read back')
      await sleep(attempt * 1000)
    }
  }

  /** Record the text on `main`, unless it already is. */
  async function recordText({ version, textSha256, text, seenAt }) {
    const path = `${textsPath(version)}/${textSha256}.json`
    if (await savedFile(path)) return
    await createFile(path, { version, textSha256, recordedAt: seenAt, text }, `Version ${version}: text ${textSha256.slice(0, 12)}`)
  }

  /** One recorded text, or null when there is none. Its version and
   * fingerprint are worked out again from its words, so a record changed by
   * hand stops the check. */
  async function recordedText(version, file) {
    const path = `${textsPath(version)}/${file}`
    const saved = await savedFile(path)
    if (!saved) return null
    const recorded = Date.parse(saved.recordedAt)
    let text
    try {
      text = readAgreement(Buffer.from(String(saved.text)))
    } catch (err) {
      if (!(err instanceof AgreementUnreadable)) throw err
    }
    if (text?.version !== version || file !== `${text.textSha256}.json` || Number.isNaN(recorded)) throw new CheckStop(`${path} is not a recorded text.`)
    return { ...text, recorded }
  }

  /** The newest text of a version recorded by a moment, or null. */
  async function textAt(version, moment) {
    let newest = null
    for (const { name: file } of (await savedFile(textsPath(version), 'application/vnd.github+json')) ?? []) {
      const text = await recordedText(version, file)
      if (text.recorded <= Date.parse(moment) && !(newest?.recorded >= text.recorded)) newest = text
    }
    return newest
  }

  async function setStatus(sha, state, description, url) {
    await need('POST', `/repos/${repo}/statuses/${sha}`, { body: { state, description, context: CHECK_NAME, ...(url ? { target_url: url } : {}) } }, 'set the check')
  }

  async function putComment(number, existing, body) {
    if (existing) {
      if (existing.body !== body) await need('PATCH', `/repos/${repo}/issues/comments/${existing.id}`, { body: { body } }, 'edit the comment')
    } else {
      await need('POST', `/repos/${repo}/issues/${number}/comments`, { body: { body } }, 'post the comment')
    }
  }

  return { pullRequest, comments, openPullRequests, agreement, recordText, textAt, hasSigned, saveSignature, setStatus, putComment }
}

/** Whether some words are the signing sentence, with nothing but space around it. */
function isSentence(words, sentence) {
  return String(words).replace(/\r\n/g, '\n').trim() === sentence
}

/** The signature in one comment, or null when it doesn't count. CONTRIBUTING.md
 * tells people what is kept, so anything new kept here must be said there. */
async function signatureIn(comment, account, agreement, gh) {
  if (comment.account !== account || comment.edited) return null
  if (!isSentence(comment.body, agreement.sentence)) return null
  const text = await gh.textAt(agreement.version, comment.postedAt)
  if (text?.sentence !== agreement.sentence) return null
  return {
    account,
    username: comment.login,
    version: agreement.version,
    textSha256: text.textSha256,
    signedAt: comment.postedAt,
    comment: { url: comment.url, words: comment.body },
  }
}

/** Find who must sign a pull request, save any signature given, and say where
 * that leaves it. */
async function decide({ gh, pr, comments, lists, newlySigned, log }) {
  const { people, problems } = whoMustSign(pr, lists)
  const result = { agreement: null, unreadable: false, unsigned: [], notSaved: [], problems }
  if (people.size === 0) return result

  try {
    result.agreement = await gh.agreement()
  } catch (err) {
    if (!(err instanceof AgreementUnreadable)) throw err
    log(`::error::${err.message}`)
    return { ...result, unreadable: true, unsigned: [...people.values()] }
  }
  // Before any comment is counted, so every one counted is for a recorded text.
  await gh.recordText(result.agreement)

  for (const [account, login] of people) {
    if (await gh.hasSigned(result.agreement.version, account)) continue
    let signature = null
    for (const comment of comments) {
      signature = await signatureIn(comment, account, result.agreement, gh)
      if (signature) break
    }
    if (!signature) {
      result.unsigned.push(login)
      continue
    }
    try {
      await gh.saveSignature(signature)
      newlySigned.add(account)
      log(`Saved the signature of account ${account}, version ${signature.version}.`)
    } catch (err) {
      log(`::error::The signature of account ${account} could not be saved: ${err?.message ?? err}`)
      result.unsigned.push(login)
      result.notSaved.push(login)
    }
  }
  return result
}

const COULD_NOT_FINISH = 'The check could not finish. Post the sentence again, or ask a maintainer.'

const isSettled = ({ unsigned, problems }) => unsigned.length === 0 && problems.length === 0

/** What the check says about one pull request, in GitHub's 140 characters. */
function statusFor({ agreement, unsigned, problems, unreadable }) {
  if (unreadable) return ['failure', 'The agreement cannot be read. A maintainer must fix it.']
  if (problems.length > 0) return ['failure', "Something must be fixed. See the check's comment on the pull request."]
  if (unsigned.length > 0) return ['failure', `${unsigned.length === 1 ? '1 person has' : `${unsigned.length} people have`} still to sign. See the check's comment.`]
  return ['success', agreement ? `Everyone who must sign has signed Version ${agreement.version}.` : 'No signature is needed.']
}

/**
 * Check one commit: every open pull request whose latest commit it is. Saves
 * what was signed, adds each signer to `newlySigned`, sets the check on the
 * commit, and keeps each pull request's one comment right.
 *
 * The status is set before the comments, so a comment that can't be posted
 * never changes what the check says: by then everyone's signature is saved, or
 * the check has failed. The run still fails, so a maintainer sees it.
 */
async function checkCommit({ gh, repo, sha, numbers, skippedAccounts, aiTools, newlySigned, runUrl, log }) {
  const checked = []
  try {
    const lists = { skipped: parseSkippedAccounts(skippedAccounts), aiTools: parseAiTools(aiTools) }
    for (const number of numbers) {
      const pr = await gh.pullRequest(number)
      // Closed, pointed elsewhere or moved on since it was listed. Its own
      // event starts a run for where it is now.
      if (!pr.open || pr.head !== sha) continue
      const comments = await gh.comments(number)
      checked.push({ number, comments, ...await decide({ gh, pr, comments, lists, newlySigned, log }) })
    }
  } catch (err) {
    // An earlier run may have passed this commit. What it knew can't be
    // confirmed now, so the check must not go on passing.
    await gh.setStatus(sha, 'error', COULD_NOT_FINISH, runUrl)
    throw err
  }
  if (checked.length === 0) return []

  const [state, description] = statusFor(checked.find((pr) => !isSettled(pr)) ?? checked.find((pr) => pr.agreement) ?? checked[0])
  await gh.setStatus(sha, state, description, runUrl)
  log(`Commit ${sha.slice(0, 7)}, pull request ${checked.map((pr) => pr.number).join(', ')}: ${state}. ${description}`)

  for (const pr of checked) {
    const waitingOn = checked.filter((other) => other !== pr && !isSettled(other)).map((other) => other.number)
    const existing = pr.comments.find((c) => c.own && c.body.startsWith(MARKER))
    if (existing || state !== 'success') await gh.putComment(pr.number, existing, commentBody({ repo, ...pr, waitingOn }))
  }
  return checked
}

/**
 * One run. `commits` and `number` name what an event is about: the commits a
 * pull request has or had, or a pull request someone commented on. `every`
 * checks all open pull requests instead, for a new agreement.
 *
 * With `every`, all of them are marked as waiting before any is checked, so
 * one this run doesn't reach stays blocked rather than passing on old terms.
 * When the open pull requests can't be listed, the commits the event is about
 * stop passing too: one of them may have just gained a pull request.
 *
 * After a new signature, every open pull request this run hasn't settled is
 * checked, and again while that saves more. Not on every run: GitHub allows
 * the workflow's token 1,000 requests an hour, and a commit 1,000 answers.
 *
 * Throws at the end for what a maintainer must look at. An unsigned pull
 * request is not that.
 */
export async function run({ repo, token, signaturesRepo, signaturesToken, skippedAccounts = SKIPPED_ACCOUNTS, aiTools = AI_TOOLS, number, commits = [], every = false, runUrl, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console.log }) {
  const gh = client({ repo, token, signaturesRepo, signaturesToken, fetchImpl, sleep })
  const named = number ? [...commits, (await gh.pullRequest(number)).head] : commits
  let open
  try {
    open = await gh.openPullRequests()
  } catch (err) {
    for (const sha of named) await gh.setStatus(sha, 'error', COULD_NOT_FINISH, runUrl)
    throw err
  }
  const heads = [...new Set(open.map((pr) => pr.head))]
  const targets = heads.filter((sha) => every || named.includes(sha))
  if (targets.length === 0) log(`No open pull request for ${BASE} to check.`)

  const failures = new Map() // By commit, so a later try's answer replaces the first.
  const attempt = async (sha, work) => {
    failures.delete(sha)
    try {
      return await work()
    } catch (err) {
      failures.set(sha, err?.message ?? String(err))
      return null
    }
  }
  if (every) {
    for (const sha of targets) await attempt(sha, () => gh.setStatus(sha, 'pending', 'The agreement or its lists changed. Checking again.', runUrl))
  }
  const newlySigned = new Set()
  const settled = new Set()
  for (let todo = targets; todo.length > 0;) {
    const signedBefore = newlySigned.size
    for (const sha of todo) {
      const numbers = open.filter((pr) => pr.head === sha).map((pr) => pr.number)
      const checked = await attempt(sha, () => checkCommit({ gh, repo, sha, numbers, skippedAccounts, aiTools, newlySigned, runUrl, log }))
      if (!checked) continue
      if (checked.every(isSettled)) settled.add(sha)
      const wrong = checked.flatMap((pr) => [
        ...(pr.unreadable ? [`Pull request ${pr.number}: the agreement cannot be read.`] : []),
        ...(pr.notSaved.length > 0 ? [`Pull request ${pr.number}: a signature could not be saved.`] : []),
      ])
      if (wrong.length > 0) failures.set(sha, wrong.join(' '))
    }
    todo = newlySigned.size > signedBefore ? heads.filter((sha) => !settled.has(sha)) : []
  }
  if (failures.size > 0) throw new CheckStop([...failures.values()].join(' '))
}

async function main(env) {
  for (const name of ['REPO', 'GH_TOKEN', 'SIGNATURES_REPO']) {
    if (!env[name]) throw new CheckStop(`${name} is not set.`)
  }
  await run({
    repo: env.REPO,
    token: env.GH_TOKEN,
    signaturesRepo: env.SIGNATURES_REPO,
    signaturesToken: env.SIGNATURES_TOKEN,
    number: Number(env.PULL_REQUEST) || null,
    commits: (env.COMMITS ?? '').split(/\s+/).filter(Boolean),
    every: env.EVERY === 'true',
    runUrl: env.RUN_URL,
  })
}

// Run only when invoked directly, not when the tests import the helpers.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.env).catch((err) => {
    console.log(`::error::${err?.message ?? err}`)
    process.exitCode = 1
  })
}
