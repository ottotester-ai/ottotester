/**
 * Tests for scripts/check-ui-internal-refs.mjs. The real checker runs as a
 * command on planted files: each failing case must make it exit non-zero
 * and name its file and line, and the passing cases must leave it at zero.
 * The repo itself must pass.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { findInternalRefs } from '../check-ui-internal-refs.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..')
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'check-ui-internal-refs.mjs')

/** Plant `files` (path → text) in a fresh folder and run the checker on it. */
async function runOn(files) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ui-refs-'))
  try {
    for (const [rel, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(root, rel)), { recursive: true })
      await writeFile(path.join(root, rel), text)
    }
    const r = spawnSync(process.execPath, [SCRIPT, root], { encoding: 'utf8' })
    return { status: r.status, out: r.stdout + r.stderr }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

// Built at run time, so this file itself never holds an issue number
// and the public-refs check stays clean on it.
const ISSUE = '#' + '3762'

const FE = 'apps/frontend/src/'
const ROUTES = 'apps/server/src/routes/'

/** Each case: a file, the line its finding is on, and the rule it breaks. */
const FAILING = [
  {
    case: 'multiline screen text',
    file: `${FE}pages/Multi.tsx`,
    text: 'export const A = () => (\n  <p>\n    Showing recent runs. A full history view\n    lands in a follow-up.\n  </p>\n)\n',
    // The line the words are on, not the line the text block starts on.
    line: 4,
    rule: 'promises a follow-up',
  },
  {
    case: 'a tooltip string',
    file: `${FE}components/Tip.tsx`,
    text: 'export const T = () => (\n  <Tooltip content="Weighted per ADR 0014." />\n)\n',
    line: 2,
    rule: 'cites an ADR',
  },
  {
    case: 'a template string',
    file: `${FE}lib/msg.ts`,
    text: 'export const m = (n: number) =>\n  `${n} users. Suspension lands in a later slice.`\n',
    line: 2,
    rule: 'mentions a slice',
  },
  {
    case: 'a two-part route error',
    file: `${ROUTES}members.ts`,
    text: "export const reason =\n  'Only an Admin can manage members. ' +\n  'See ADR 0010.'\n",
    line: 3,
    rule: 'cites an ADR',
  },
  {
    case: 'text split by a tag',
    file: `${FE}components/Split.tsx`,
    text: 'export const S = () => (\n  <p>\n    Scores are weighted per ADR <strong>0014</strong>.\n  </p>\n)\n',
    line: 3,
    rule: 'cites an ADR',
  },
  {
    case: 'a source path',
    file: `${FE}pages/Config.tsx`,
    text: 'export const C = () => <code>apps/server/src/infrastructure/email/templates/</code>\n',
    line: 1,
    rule: 'names a source path',
  },
  {
    case: 'our #NNNN',
    file: `${FE}pages/Soon.tsx`,
    text: `export const S = () => <p>Tracked in ${ISSUE}.</p>\n`,
    line: 1,
    rule: 'cites an issue or pull request number',
  },
]

for (const c of FAILING) {
  test(`fails on ${c.case}, naming the file and line`, async () => {
    const { status, out } = await runOn({ [c.file]: c.text })
    assert.equal(status, 1, out)
    assert.ok(out.includes(`${c.file}:${c.line}  ${c.rule}`), out)
  })
}

const PASSING = {
  [`${FE}pages/Comments.tsx`]: [
    `// See ADR 0014, a later slice, ${ISSUE}, apps/server/src/x.ts`,
    '/* lands in a follow-up, ADR 0010 */',
    '/** Moved from src/lib/old.ts (ADR 0008). */',
    'export const A = () => <p>{/* ADR 0014 follow-up in a later slice */}Plain text.</p>',
  ].join('\n'),
  [`${FE}pages/Imports.tsx`]: [
    "import { x } from '@/lib/slice.js'",
    "export { y } from './follow-up.tsx'",
    "type T = 'slice' | 'follow-up'",
    "const m = () => import('./adr-0014.mjs')",
  ].join('\n'),
  [`${FE}pages/Colors.tsx`]: [
    "const a = '#0052cc'",
    "const b = { color: '#666', border: '1px solid #000000' }",
    'export const C = () => <div style={{ color: "#1234" }}>Step 2 of 3</div>',
  ].join('\n'),
  // A customer's pull request number, shown on a run.
  [`${FE}components/Attribution.tsx`]: 'export const P = ({ n }: { n: number }) => <span>PR #{n}</span>\n',
  [`${ROUTES}ok.ts`]: "// ADR 0010 explains who may do this.\nexport const m = 'Only an Admin can manage members.'\n",
  // Tests are not screen text.
  [`${ROUTES}__tests__/ok.test.ts`]: "const m = 'See ADR 0010.'\n",
}

test('passes on comments, imports, colors and a customer PR number', async () => {
  const { status, out } = await runOn(PASSING)
  assert.equal(status, 0, out)
})

test('reads JSX text holding // as text, not as a comment', () => {
  const found = findInternalRefs('const a = <p>https://docs.example.com — see ADR 0012</p>', 'a.tsx')
  assert.deepEqual(found.map(f => f.rule), ['cites an ADR'])
})

test('array slicing in code is not screen text', () => {
  assert.deepEqual(findInternalRefs('const a = list.slice(0, 3).map(x => `${x}`)', 'a.ts'), [])
})

test('the repo itself passes', () => {
  const r = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stdout + r.stderr)
})
