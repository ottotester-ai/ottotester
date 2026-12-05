/**
 * End-to-end tests for scripts/check-public-repo-refs.mjs. Each test builds
 * a throwaway git repo with its own rules (a made-up name, `secretco`, and
 * made-up addresses), so no real private name appears here, and runs the
 * guard as CI would.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, mkdir, mkdtemp, rm, readFile } from 'node:fs/promises'
import * as path from 'node:path'
import * as os from 'node:os'
import { spawnSync, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const GUARD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'check-public-repo-refs.mjs')
const RULES = { rules: [{ name: 'company', pattern: '\\bsecretco\\b' }] }

/** Issue numbers in this file carry an N before the number sign, which
 * comes off as each test runs, so the guard, which reads this file too,
 * finds none. */
const H = text => text.replaceAll('N#', '#')

async function makeRepo(files, rules = RULES) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'public-refs-'))
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  await mkdir(path.join(dir, 'scripts', 'public-refs'), { recursive: true })
  await writeFile(path.join(dir, 'rules.json'), JSON.stringify(rules))
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
    await writeFile(path.join(dir, rel), H(content))
  }
  git('add', '-A')
  git('commit', '-q', '-m', 'base')
  return { dir, git }
}

const SETTING = 'PUBLIC_REFS_PRIVATE_NAMES'
const asSetting = list => Buffer.from(JSON.stringify(list)).toString('base64')

/** Runs the guard in `dir` with that repo's rules, and the private list
 * from `dir/names.json` when a test writes one, or from the setting in
 * `env`. Never the real private list. */
function run(dir, ...args) {
  const opts = typeof args.at(-1) === 'object' ? args.pop() : {}
  const env = { ...process.env, ...opts.env }
  if (!opts.env?.[SETTING]) delete env[SETTING]
  const r = spawnSync(
    process.execPath,
    [GUARD, '--rules', path.join(dir, 'rules.json'), '--names', path.join(dir, 'names.json'), ...args],
    { cwd: dir, encoding: 'utf8', env },
  )
  return { code: r.status, out: r.stdout + r.stderr }
}

test('fails on a new mention, in a comment too, and prints no matched text', async () => {
  const { dir } = await makeRepo({ 'src/a.ts': '// built for SecretCo\nexport const x = 1\n' })
  try {
    const r = run(dir)
    assert.equal(r.code, 1)
    assert.match(r.out, /src\/a\.ts:1 {2}company$/m)
    assert.doesNotMatch(r.out, /built for/i)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('passes on neutral examples and bare issue numbers', async () => {
  const { dir } = await makeRepo({ 'a.md': 'See N#123. Write to jane@example.com. secretcompany is a different word.\n' })
  try {
    assert.equal(run(dir).code, 0)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('scans a large text file to the end', async () => {
  const filler = 'x'.repeat(100) + '\n'
  const { dir } = await makeRepo({ 'big.txt': filler.repeat(30000) + 'secretco\n' })
  try {
    assert.equal(run(dir).code, 1)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('ignores files marked export-ignore', async () => {
  const { dir } = await makeRepo({
    '.gitattributes': 'internal/** export-ignore\n',
    'internal/notes.md': 'secretco\n',
  })
  try {
    assert.equal(run(dir).code, 0)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

// ── The issue-number rule and exemptions ─────────────────────

const REAL_RULES = JSON.parse(await readFile(path.resolve(path.dirname(GUARD), 'public-refs', 'rules.json'), 'utf8'))
const ISSUE_RULE = REAL_RULES.rules.find((r) => r.name === 'issue-number')

const issueRule = new RegExp(ISSUE_RULE.pattern, 'i')

test('the issue-number rule catches this repo\'s numbers in every form', () => {
  for (const line of [
    '// Fixed the empty state (N#1471).',
    '// Same as the server, per N#874.',
    ' * N#2096 — per-reference-doc filter',
    '// pre-N#941 templates had no id',
    '// PR N#521 Copilot review',
    '// see ottotesterN#253',
    '// ottotesterN#7 is ours too',
    '// ottotester-ai/ottotesterN#12',
    "it('shows the badge (N#2265)', () => {})",
    "it('N#1494: with no candidates', () => {})",
    '# Seen on N#2379 in CI',
    'Fixed in N#12.',
    '// see `N#1471` for why',
    "'see N#123'",
  ].map(H)) {
    assert.ok(issueRule.test(line), `should match: ${line}`)
  }
})

test('the issue-number rule leaves links, other repositories and one-digit numbers alone', () => {
  for (const line of [
    '// see better-auth#1580 upstream',
    '// microsoft/playwright#12345',
    "// acme/ottotester#123 is someone else's",
    '[section](#123)',
    '<a href="#123">x</a>',
    "<a href={'#123'}>x</a>",
    'filter: url(#123)',
    ' * docs/adrs/README.md#0011-password-policy',
    "  .replace(/'/g, '&#39;')",
    "expect(issueNumberSearched(' #7 ')).toBe('7')",
    "expect(issueNumberSearched(' #123456 ')).toBe('123456')",
    '// decision #2, step #3',
  ]) {
    assert.ok(!issueRule.test(line), `should not match: ${line}`)
  }
})

// A color is told by its surroundings, never by its digits. Every number
// here is both a possible issue and a valid color, so only the surroundings
// decide.
test('the issue-number rule tells a color from an issue by its surroundings', () => {
  for (const line of [
    "color: '#123',",
    "const c = '#1234'",
    '  color: #333;',
    '  border: 1px solid #333;',
    '  background:#123;',
    '  --accent: #1234;',
    '<div style="color:#888;font-size:8px">',
    "style={{ border: '1px solid #333' }}",
    'background: linear-gradient(135deg, #123 0%, #456 100%);',
    'className="bg-[#333] text-[#123]"',
    'className="border-[#1234]/50"',
    'fill="#1234"',
    "accent='#555'",
    "fill: '#888888'",
    "accent='#38bdf8'",
    "stopColor='#0052CC'",
  ]) {
    assert.ok(!issueRule.test(line), `a color should pass: ${line}`)
  }
  for (const line of [
    '// Fixed in N#333.',
    '// the N#555 rename',
    '// Note: N#333',
    '// color: fixed in N#333',
    '// background work, see N#444',
    '// the border bug was N#888',
    '{/* N#1932 — 14 columns no longer fit */}',
  ].map(H)) {
    assert.ok(issueRule.test(line), `an issue should be caught: ${line}`)
  }
})

const EXEMPT_RULES = {
  rules: [{
    name: 'issue',
    pattern: '#\\d{2,}',
    exempt: [{ path: 'tests/old.test.ts', reason: 'Holds the exact old generated line.' }],
  }],
}

test('an exemption covers only the file it names', async () => {
  const { dir } = await makeRepo({ 'tests/old.test.ts': "const OLD = 'pause (N#1642)'\n", 'src/a.ts': '// see N#1642\n' }, EXEMPT_RULES)
  try {
    const r = run(dir)
    assert.equal(r.code, 1)
    assert.match(r.out, /src\/a\.ts:1 {2}issue$/m)
    assert.doesNotMatch(r.out, /old\.test\.ts/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('an exemption with no reason is refused', async () => {
  const noReason = { rules: [{ name: 'issue', pattern: '#\\d{2,}', exempt: [{ path: 'tests/old.test.ts', reason: ' ' }] }] }
  const { dir } = await makeRepo({ 'tests/old.test.ts': "const OLD = 'pause (N#1642)'\n" }, noReason)
  try {
    const r = run(dir)
    assert.notEqual(r.code, 0)
    assert.match(r.out, /needs a path and a reason/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('an exemption fails once its file no longer matches', async () => {
  const { dir } = await makeRepo({ 'tests/old.test.ts': "const OLD = 'pause'\n" }, EXEMPT_RULES)
  try {
    const r = run(dir)
    assert.equal(r.code, 1)
    assert.match(r.out, /tests\/old\.test\.ts {2}issue {2}exemption no longer needed/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('--root honors exemptions and nothing else', async () => {
  const { dir } = await makeRepo({ 'tests/old.test.ts': "const OLD = 'pause (N#1642)'\n" }, EXEMPT_RULES)
  const staged = await mkdtemp(path.join(os.tmpdir(), 'public-refs-staged-'))
  try {
    await mkdir(path.join(staged, 'tests'), { recursive: true })
    await writeFile(path.join(staged, 'tests', 'old.test.ts'), H("const OLD = 'pause (N#1642)'\n"))
    assert.equal(run(dir, '--root', staged).code, 0)

    await writeFile(path.join(staged, 'a.md'), H('See N#1642.\n'))
    const r = run(dir, '--root', staged)
    assert.equal(r.code, 1)
    assert.match(r.out, /a\.md:1 {2}issue/)
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(staged, { recursive: true, force: true })
  }
})

// ── Staged copies, the private list and commits ─────────────────────

test('--root scans a staged copy as plain files, folders like build/ included', async () => {
  const { dir } = await makeRepo({})
  const staged = await mkdtemp(path.join(os.tmpdir(), 'public-refs-staged-'))
  try {
    await writeFile(path.join(staged, 'a.md'), 'secretco\n')
    const r = run(dir, '--root', staged)
    assert.equal(r.code, 1)
    assert.match(r.out, /a\.md:1 {2}company/)

    await writeFile(path.join(staged, 'a.md'), 'clean\n')
    assert.equal(run(dir, '--root', staged).code, 0)

    await mkdir(path.join(staged, 'build'), { recursive: true })
    await writeFile(path.join(staged, 'build', 'notes.txt'), 'secretco\n')
    assert.equal(run(dir, '--root', staged).code, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(staged, { recursive: true, force: true })
  }
})

const NAMES = { rules: [{ name: 'maintainer', pattern: '\\bjanedoe\\b' }] }

test('reads the private names from the file, or from the setting, which wins', async () => {
  const { dir } = await makeRepo({ 'a.md': 'by janedoe\n', 'b.md': 'by johnroe\n' })
  try {
    assert.equal(run(dir, '--from', 'fork').code, 0, 'no list: the names are unknown')
    await writeFile(path.join(dir, 'names.json'), JSON.stringify(NAMES))
    const r = run(dir)
    assert.equal(r.code, 1)
    assert.match(r.out, /a\.md:1 {2}maintainer/)
    assert.doesNotMatch(r.out, /janedoe/)

    const other = { rules: [{ name: 'maintainer', pattern: '\\bjohnroe\\b' }] }
    const viaSetting = run(dir, { env: { [SETTING]: asSetting(other) } })
    assert.match(viaSetting.out, /b\.md:1 {2}maintainer/)
    assert.doesNotMatch(viaSetting.out, /a\.md/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('with no private list, a branch or main fails and a fork or a laptop is told it was skipped', async () => {
  const { dir } = await makeRepo({ 'a.md': 'clean\n' })
  try {
    for (const from of ['branch', 'main']) {
      const r = run(dir, '--from', from)
      assert.equal(r.code, 1, from)
      assert.match(r.out, /private names list missing/)
    }
    for (const args of [['--from', 'fork'], []]) {
      const r = run(dir, ...args)
      assert.equal(r.code, 0)
      assert.match(r.out, /skipped/)
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('a private list that cannot be read fails everywhere and quotes none of it', async () => {
  const { dir } = await makeRepo({ 'a.md': 'clean\n' })
  try {
    const r = run(dir, '--from', 'fork', { env: { [SETTING]: 'janedoe-not-base64' } })
    assert.equal(r.code, 1)
    assert.doesNotMatch(r.out, /janedoe/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('a broken private rule fails without quoting its pattern', async () => {
  const { dir } = await makeRepo({ 'a.md': 'clean\n' })
  try {
    const broken = { rules: [{ name: 'maintainer', pattern: 'janedoe(' }] }
    const r = run(dir, '--from', 'fork', { env: { [SETTING]: asSetting(broken) } })
    assert.equal(r.code, 1)
    assert.match(r.out, /private list is broken/)
    assert.doesNotMatch(r.out, /janedoe/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

const NOREPLY = '12345+jane@users.noreply.github.com'
const PRIVATE = 'jane.private@example.net'
const LIST = { ...NAMES, addresses: [PRIVATE, '@corp.example.com'] }

/** A repo with one base commit, then `commits` on top, each
 * `{ author, committer, message }`. Returns the range of the new ones. */
async function repoWithCommits(commits) {
  const { dir, git } = await makeRepo({ 'a.md': 'base\n' })
  for (const [i, c] of commits.entries()) {
    await writeFile(path.join(dir, 'a.md'), `change ${i}\n`)
    git('add', '-A')
    execFileSync('git', ['commit', '-q', '-m', c.message ?? 'change'], {
      cwd: dir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'A', GIT_AUTHOR_EMAIL: c.author ?? NOREPLY,
        GIT_COMMITTER_NAME: 'C', GIT_COMMITTER_EMAIL: c.committer ?? NOREPLY,
      },
    })
  }
  return { dir, range: `HEAD~${commits.length}..HEAD` }
}

function noAddressIn(out) {
  assert.doesNotMatch(out, /jane\.private|corp\.example|users\.noreply/)
}

test('commits: a listed address as author, committer, in a message or at a listed domain fails, naming the commit and field', async () => {
  const { dir, range } = await repoWithCommits([
    { author: PRIVATE },
    { message: `fix\n\nCo-authored-by: Jane <${PRIVATE}>` },
    { message: 'fix\n\nCo-authored-by: Jane <jane@corp.example.com>' },
    { message: 'mail jane@corp.example.com.au or jane@sub.corp.example.community' },
  ])
  try {
    const r = run(dir, '--commits', range, '--from', 'fork', { env: { [SETTING]: asSetting(LIST) } })
    assert.equal(r.code, 1)
    assert.equal(r.out.match(/ {2}author {2}a private address/g)?.length, 1)
    assert.equal(r.out.match(/ {2}message {2}a private address/g)?.length, 2, 'another domain that only starts the same is not listed')
    assert.match(r.out, /\b[0-9a-f]{12} {2}message/)
    noAddressIn(r.out)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('commits: the squash message GitHub would write is checked too', async () => {
  const { dir, range } = await repoWithCommits([{}])
  try {
    const file = path.join(dir, 'squash.txt')
    await writeFile(file, `Co-authored-by: Jane <${PRIVATE}>\n`)
    const env = { env: { [SETTING]: asSetting(LIST) } }
    const r = run(dir, '--commits', range, '--from', 'branch', '--squash-message', file, env)
    assert.equal(r.code, 1)
    assert.match(r.out, /squash message {2}a private address/)
    noAddressIn(r.out)

    await writeFile(file, 'Co-authored-by: Someone <99+someone@users.noreply.github.com>\n')
    assert.equal(run(dir, '--commits', range, '--from', 'branch', '--squash-message', file, env).code, 0)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('commits: a branch needs no-reply authors and committers, main no-reply committers, and a fork keeps its own', async () => {
  const outsider = 'someone@example.org'
  const env = { env: { [SETTING]: asSetting(LIST) } }
  const { dir, range } = await repoWithCommits([{ author: outsider }, { committer: outsider }, { committer: 'noreply@github.com' }])
  try {
    const branch = run(dir, '--commits', range, '--from', 'branch', env)
    assert.equal(branch.code, 1)
    assert.equal(branch.out.match(/not a GitHub no-reply address/g)?.length, 2)
    assert.doesNotMatch(branch.out, /example\.org/)

    const main = run(dir, '--commits', range, '--from', 'main', env)
    assert.equal(main.code, 1)
    assert.equal(main.out.match(/committer {2}not a GitHub no-reply address/g)?.length, 1)
    assert.doesNotMatch(main.out, / {2}author /)

    assert.equal(run(dir, '--commits', range, '--from', 'fork', env).code, 0)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('commits: with no address list, a branch or main fails and a fork is told it was skipped', async () => {
  const { dir, range } = await repoWithCommits([{}])
  try {
    await writeFile(path.join(dir, 'names.json'), JSON.stringify(NAMES))
    for (const from of ['branch', 'main']) {
      const r = run(dir, '--commits', range, '--from', from)
      assert.equal(r.code, 1, from)
      assert.match(r.out, /private address list missing/)
    }
    const fork = run(dir, '--commits', range, '--from', 'fork')
    assert.equal(fork.code, 0)
    assert.match(fork.out, /skipped/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('commits: a range that cannot be read fails', async () => {
  const { dir } = await repoWithCommits([{}])
  try {
    const r = run(dir, '--commits', 'no-such-ref..HEAD', '--from', 'fork', { env: { [SETTING]: asSetting(LIST) } })
    assert.equal(r.code, 1)
    assert.match(r.out, /Couldn't read the commits/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

