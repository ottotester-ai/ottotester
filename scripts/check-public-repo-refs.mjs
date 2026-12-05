#!/usr/bin/env node
/**
 * check-public-repo-refs: fail when a private name, or an issue number a
 * reader can't open, would reach the public repo, and when a commit would
 * publish a private email address.
 *
 * Two lists feed it:
 *
 *   - `scripts/public-refs/rules.json`, public: the issue-number rule.
 *     The issues behind the numbers stay private, or belong to the public
 *     tracker, and a number in code is a dead link either way.
 *   - The private names: our org, the company, the maintainer, the cloud
 *     account. They can't sit in a public file, so they come from the
 *     `PUBLIC_REFS_PRIVATE_NAMES` setting (base64 of the JSON, a CI secret)
 *     or from `scripts/public-refs/private-names.json`, a file only the
 *     private repo holds. The setting wins. The setting also holds the
 *     private email addresses, which are in no file at all.
 *
 * Files:
 *
 *   node scripts/check-public-repo-refs.mjs [--from branch|main|fork]
 *     Scans every tracked file not marked export-ignore.
 *
 *   node scripts/check-public-repo-refs.mjs --root <dir>
 *     Scans a folder as plain files, every file but `.git`. The export
 *     runs this on the copy it is about to publish.
 *
 * Commits:
 *
 *   node scripts/check-public-repo-refs.mjs --commits <range> --from branch|main|fork
 *       [--squash-message <file>]
 *     Reads each commit's author, committer and message. A listed address
 *     anywhere fails, and so does one in the squash message GitHub would
 *     write, given as a file. From a branch of the public repo the author
 *     and committer must be GitHub no-reply addresses; on main, the
 *     committer. A fork's commits keep their author's own address.
 *
 * `--from` says where the change comes from, so the guard knows what a
 * missing list means. On a branch or on main the lists must be there, and
 * the check fails without them. A fork's run gets no secrets, and neither
 * does a contributor's machine, so with `--from fork` or no `--from` that
 * part is skipped with a notice. The issue-number rule always runs.
 *
 * A failure prints the file and line, or the commit and field, and the
 * rule. Never the matched text or the address, so a private detail is not
 * copied into a public CI log.
 *
 * A rule may name files it does not apply to (`exempt`), each with a
 * reason, for text that must stay exactly as it is. The exemption fails
 * once its file no longer matches, so the list can't outlive its reason.
 *
 * Zero dependencies, so CI runs it without installing anything.
 */

import { existsSync, promises as fs } from 'node:fs'
import * as path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))

/** The setting that carries the private names and addresses. */
export const NAMES_SETTING = 'PUBLIC_REFS_PRIVATE_NAMES'

const FROM = new Set(['branch', 'main', 'fork'])

function parseArgs(argv) {
  const opts = {
    root: null,
    from: null,
    commits: null,
    squashMessage: null,
    rules: path.join(SCRIPT_DIR, 'public-refs', 'rules.json'),
    names: path.join(SCRIPT_DIR, 'public-refs', 'private-names.json'),
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--root') opts.root = argv[++i]
    else if (a === '--from') opts.from = argv[++i]
    else if (a === '--commits') opts.commits = argv[++i]
    else if (a === '--squash-message') opts.squashMessage = argv[++i]
    else if (a === '--rules') opts.rules = argv[++i]
    else if (a === '--names') opts.names = argv[++i]
    else throw new Error(`Unknown argument: ${a}`)
  }
  if (opts.from !== null && !FROM.has(opts.from)) throw new Error('--from takes branch, main or fork.')
  if (opts.commits !== null && opts.from === null) throw new Error('--commits needs --from branch, main or fork.')
  return opts
}

/** Each rule's pattern, and the files it does not apply to. An exemption
 * with no reason is refused: it is the reason that keeps the list short. */
function compileRules(rules) {
  return rules.map(r => {
    const exempt = new Set()
    for (const e of r.exempt ?? []) {
      if (typeof e?.path !== 'string' || typeof e?.reason !== 'string' || !e.reason.trim()) {
        throw new Error(`Rule ${r.name}: every exempt entry needs a path and a reason.`)
      }
      exempt.add(e.path)
    }
    return { name: r.name, re: new RegExp(r.pattern, 'i'), exempt }
  })
}

/**
 * The private list: `{ rules, addresses }`, either of which may be null
 * when it isn't there. The setting wins over the file. A list that is
 * there but can't be read throws, with a message that quotes none of it.
 */
export async function loadPrivateList(namesFile, env = process.env) {
  const raw = env[NAMES_SETTING]?.trim()
  let parsed
  if (raw) {
    try {
      parsed = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'))
    } catch {
      throw new Error(`${NAMES_SETTING} is set but isn't base64 of a JSON list.`)
    }
  } else if (existsSync(namesFile)) {
    try {
      parsed = JSON.parse(await fs.readFile(namesFile, 'utf8'))
    } catch {
      throw new Error(`${path.basename(namesFile)} isn't a JSON list.`)
    }
  } else {
    return { rules: null, addresses: null }
  }
  const rules = Array.isArray(parsed?.rules) && parsed.rules.length > 0 ? parsed.rules : null
  const addresses = Array.isArray(parsed?.addresses) && parsed.addresses.length > 0 ? parsed.addresses : null
  if (addresses && !addresses.every(a => typeof a === 'string' && /^[^@\s]*@[^@\s]+\.[^@\s]+$/.test(a))) {
    throw new Error('The private list has an address that is neither name@domain nor @domain.')
  }
  return { rules, addresses: addresses?.map(a => a.toLowerCase()) ?? null }
}

function git(cwd, args, input) {
  return execFileSync('git', args, { cwd, input, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] })
}

/** Tracked files the export keeps: everything not marked export-ignore. */
function exportedFiles(repo) {
  const files = git(repo, ['ls-files', '-z']).split('\0').filter(Boolean)
  if (files.length === 0) return []
  // check-attr -z prints path, attribute, value triples separated by NULs.
  const out = git(repo, ['check-attr', '-z', '--stdin', 'export-ignore'], files.join('\0')).split('\0')
  const ignored = new Set()
  for (let i = 0; i + 2 < out.length; i += 3) {
    if (out[i + 2] === 'set') ignored.add(out[i])
  }
  return files.filter(f => !ignored.has(f))
}

/** Every file under a folder, as plain files. Only `.git` is skipped:
 * anything else in the folder would be published, so it is scanned. */
async function stagedFiles(root, dir = root, acc = []) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (entry.name === '.git') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) await stagedFiles(root, full, acc)
    else if (entry.isFile()) acc.push(path.relative(root, full).split(path.sep).join('/'))
  }
  return acc
}

/** Every rule match, one per line per rule, outside the files a rule
 * exempts. Binary files (a NUL byte near the start) are skipped; text
 * files of any size are scanned. Also returns which exemptions a match
 * actually used, so an unused one can be reported. */
async function scan(root, files, rules) {
  const hits = []
  const exemptUsed = new Set()
  for (const rel of files) {
    let buf
    try {
      buf = await fs.readFile(path.join(root, rel))
    } catch (e) {
      if (e.code === 'ENOENT') continue // deleted in the working tree
      throw e
    }
    if (buf.subarray(0, 8000).includes(0)) continue
    const lines = buf.toString('utf8').split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      for (const rule of rules) {
        if (rule.re.test(lines[i])) {
          if (rule.exempt.has(rel)) exemptUsed.add(`${rule.name}\0${rel}`)
          else hits.push(`  ${rel}:${i + 1}  ${rule.name}`)
        }
      }
    }
  }
  return { hits, exemptUsed }
}

/** An exemption whose file no longer matches its rule: the reason it was
 * granted is gone, so the entry should be too. */
function unusedExemptions(rules, exemptUsed) {
  const out = []
  for (const rule of rules) {
    for (const rel of rule.exempt) {
      if (!exemptUsed.has(`${rule.name}\0${rel}`)) out.push(`  ${rel}  ${rule.name}  exemption no longer needed: remove it from the rule`)
    }
  }
  return out
}

/** GitHub's no-reply addresses: a user's own, and the one GitHub commits
 * as when it merges or edits on the web. */
export function isNoReply(email) {
  return /^(?:\d+\+)?[\w.-]+@users\.noreply\.github\.com$/i.test(email) || email.toLowerCase() === 'noreply@github.com'
}

function escape(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Whether `email` is a listed address, or at a listed `@domain`. Exact:
 * a subdomain is a different domain. */
export function isListed(email, addresses) {
  const e = email.trim().toLowerCase()
  return addresses.some(a => (a.startsWith('@') ? e.endsWith(a) : e === a))
}

/** Whether `text` holds a listed address, or any address at a listed
 * `@domain`, anywhere: a trailer counts wherever a squash put it. */
export function mentionsListed(text, addresses) {
  return addresses.some(a => {
    const before = a.startsWith('@') ? '' : '(?<![\\w.+-])'
    return new RegExp(`${before}${escape(a)}(?![\\w-]|\\.[\\w-])`, 'i').test(text)
  })
}

/**
 * Problems in the commits of `range`, one line each, naming the commit
 * and the field. Never the address. `addresses` is null when the list
 * isn't there, and then only the no-reply rule applies.
 */
export function commitProblems(repo, range, from, addresses, squashMessage = null) {
  let log
  try {
    log = git(repo, ['log', '--format=%H%x00%ae%x00%ce%x00%B%x1e', range])
  } catch {
    throw new Error(`Couldn't read the commits in ${range}.`)
  }
  const problems = []
  for (const record of log.split('\x1e')) {
    const fields = record.replace(/^\n/, '').split('\0')
    if (fields.length < 4) continue
    const [sha, author, committer, message] = fields
    const id = sha.slice(0, 12)
    if (from === 'branch' && !isNoReply(author)) problems.push(`  ${id}  author  not a GitHub no-reply address`)
    if ((from === 'branch' || from === 'main') && !isNoReply(committer)) problems.push(`  ${id}  committer  not a GitHub no-reply address`)
    if (addresses) {
      if (isListed(author, addresses)) problems.push(`  ${id}  author  a private address`)
      if (isListed(committer, addresses)) problems.push(`  ${id}  committer  a private address`)
      if (mentionsListed(message, addresses)) problems.push(`  ${id}  message  a private address`)
    }
  }
  if (addresses && squashMessage !== null && mentionsListed(squashMessage, addresses)) {
    problems.push('  squash message  a private address')
  }
  return problems
}

/** Fail on a branch or main, warn anywhere else, when a list is missing. */
function missing(what, from, problems) {
  if (from === 'branch' || from === 'main') {
    problems.push(`  ${what} missing: set ${NAMES_SETTING}`)
  } else {
    console.log(`public refs: ${what} not available here, so that part was skipped.`)
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const list = await loadPrivateList(opts.names)
  const problems = []

  if (opts.commits !== null) {
    if (!list.addresses) missing('the private address list', opts.from, problems)
    let squash = null
    if (opts.squashMessage) {
      try {
        squash = await fs.readFile(opts.squashMessage, 'utf8')
      } catch {
        throw new Error("Couldn't read the squash message.")
      }
    }
    const repo = git(process.cwd(), ['rev-parse', '--show-toplevel']).trim()
    problems.push(...commitProblems(repo, opts.commits, opts.from, list.addresses, squash))
    if (problems.length) {
      console.error(`\nThese commits can't go to the public repo:\n\n${problems.join('\n')}\n`)
      console.error(
        'Commit with your GitHub no-reply address (GitHub, Settings, Emails), and keep\n' +
        'listed addresses out of messages and co-author lines. Then rewrite the branch.\n',
      )
      process.exit(1)
    }
    console.log('public refs: commits OK.')
    return
  }

  const rules = compileRules(JSON.parse(await fs.readFile(opts.rules, 'utf8')).rules)
  if (list.rules) {
    // The private rules' own error would quote their pattern, which is a
    // private name. Say only that one is broken.
    try {
      rules.push(...compileRules(list.rules))
    } catch {
      throw new Error('A rule in the private list is broken: a bad pattern, or an exemption with no reason.')
    }
  }
  else missing('the private names list', opts.from, problems)

  let root
  let files
  if (opts.root) {
    root = path.resolve(opts.root)
    files = await stagedFiles(root)
  } else {
    root = git(process.cwd(), ['rev-parse', '--show-toplevel']).trim()
    files = exportedFiles(root)
  }
  const { hits, exemptUsed } = await scan(root, files, rules)
  problems.push(...hits, ...unusedExemptions(rules, exemptUsed))

  if (problems.length) {
    console.error(`\nThese would reach the public repo:\n\n${problems.join('\n')}\n`)
    console.error(
      '  - a name: remove it, or use a neutral placeholder (acme-corp, Jane Doe, example.com).\n' +
      '  - an issue number: say the reason in words, or point at a file, a symbol or an ADR.\n' +
      '  - exemption no longer needed: delete that entry from the rule\'s `exempt` list.\n',
    )
    process.exit(1)
  }
  console.log('public refs: OK.')
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
