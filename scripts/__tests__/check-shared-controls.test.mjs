/**
 * Tests for scripts/check-shared-controls.mjs. The real checker runs as a
 * command on planted files: each failing case must make it exit non-zero
 * and name its file, its line and the shared control to use, and the
 * passing cases must leave it at zero. Its advice comes from AGENTS.md, so
 * the planted folder gets a copy, changed where a test needs it.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..')
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'check-shared-controls.mjs')
const AGENTS = await readFile(path.join(REPO_ROOT, 'AGENTS.md'), 'utf8')
const LIST = 'apps/frontend/shared-controls-exceptions.json'

/** Plant `files` (path → text) in a fresh folder and run the checker on it. */
async function runOn(files, { agents = AGENTS } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'shared-controls-'))
  try {
    await writeFile(path.join(root, 'AGENTS.md'), agents)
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

const FE = 'apps/frontend/src/'
const UI = "import { Button, Chip, PopoverPanel, ToggleButton, buttonVariants, useRowDetails, useSplitDisclosure } from '@/components/ui'\n"
const BUTTON = 'Button (AGENTS.md: "Any button, or a link that looks like one")'
const TEXT = 'TextField (AGENTS.md: "Type a line or a few lines of text")'

/** Each case: a file, the line its finding is on, what it says, and the advice. */
const FAILING = [
  {
    case: 'a router link styled with buttonVariants',
    text: UI + "import { Link } from 'react-router-dom'\nexport const A = () => (\n  <Link to=\"/runs\" className={buttonVariants({ variant: 'outline' })}>Runs</Link>\n)\n",
    line: 4,
    what: 'a link styled with buttonVariants',
    use: BUTTON,
  },
  {
    case: 'a quoted role',
    text: 'export const A = () => <div role="button" tabIndex={0}>Go</div>\n',
    line: 1,
    what: 'role="button" set by hand',
    use: BUTTON,
  },
  {
    case: 'a role in braces',
    text: "export const A = () => (\n  <li role={'menuitem'}>Rename</li>\n)\n",
    line: 2,
    what: 'role="menuitem" set by hand',
    use: 'Menu (AGENTS.md: "Any other button that opens a list of actions (an app picker, an export)")',
  },
  {
    case: 'a role in an object of props',
    text: "const props = { role: 'switch' }\nexport const A = () => <span {...props} />\n",
    line: 1,
    what: "role: 'switch' set by hand",
    use: 'Switch (AGENTS.md: "Turn a setting on or off, taking effect at once")',
  },
  {
    case: 'an input with no type',
    text: 'export const A = () => <input value="x" readOnly />\n',
    line: 1,
    what: 'an <input> with no type, which is a text box',
    use: TEXT,
  },
  {
    case: 'a url input',
    text: 'export const A = () => (\n  <form>\n    <input type="url" />\n  </form>\n)\n',
    line: 3,
    what: 'an <input type="url">',
    use: TEXT,
  },
  {
    case: 'a checkbox input in braces',
    text: "export const A = () => <input type={'checkbox'} />\n",
    line: 1,
    what: 'an <input type="checkbox">',
    use: 'Checkbox (AGENTS.md: "Tick a box")',
  },
  {
    case: 'a shared Button imported under another name, with onClick',
    text: "import { Button as Action } from '@/components/ui'\nexport const A = () => <Action onClick={() => {}}>Go</Action>\n",
    line: 2,
    what: 'onClick on the shared Button',
    use: BUTTON,
  },
  {
    case: 'a plain <select>',
    text: 'export const A = () => <select><option>One</option></select>\n',
    line: 1,
    what: 'a plain <select>',
    use: 'Select (AGENTS.md: "Pick one item from a short list")',
  },
  {
    case: 'a plain <details>',
    text: 'export const A = () => (\n  <details>\n    <summary>More</summary>\n  </details>\n)\n',
    line: 2,
    what: 'a plain <details>',
    use: 'Disclosure',
  },
  {
    case: 'aria-pressed set by hand',
    text: 'export const A = ({ on }: { on: boolean }) => <Chip aria-pressed={on}>Mine</Chip>\n',
    line: 1,
    what: 'aria-pressed set by hand',
    use: 'ToggleButton',
    pre: UI,
  },
  {
    case: 'a spread it can\'t read',
    text: "import { makeProps } from './props'\nexport const A = () => <div {...makeProps()} />\n",
    line: 2,
    what: "props spread from `makeProps()`, which it can't read",
    use: BUTTON,
  },
  {
    case: 'a button made with a React Aria hook',
    text: "import { useButton } from 'react-aria'\nexport function A() {\n  const { buttonProps } = useButton({}, null as never)\n  return <div {...buttonProps}>Go</div>\n}\n",
    line: 4,
    what: 'a control made with a React Aria hook on a plain element',
    use: BUTTON,
  },
  {
    case: 'a router link spreading an object that holds buttonVariants',
    text: UI + "import { Link } from 'react-router-dom'\nconst look = { className: buttonVariants({ variant: 'outline' }) }\nexport const A = () => <Link to=\"/runs\" {...look}>Runs</Link>\n",
    line: 4,
    what: 'a link styled with buttonVariants',
    use: BUTTON,
  },
  {
    case: 'a router link whose className is a local name set to buttonVariants',
    text: UI + "import { Link } from 'react-router-dom'\nconst cls = buttonVariants({ size: 'sm' })\nexport const A = () => <Link to=\"/runs\" className={cls}>Runs</Link>\n",
    line: 4,
    what: 'a link styled with buttonVariants',
    use: BUTTON,
  },
  {
    case: "a router link whose className it can't read",
    text: "import { Link } from 'react-router-dom'\nexport const A = ({ className }: { className: string }) => <Link to=\"/runs\" className={className}>Runs</Link>\n",
    line: 2,
    what: "a link whose className it can't read (`className`)",
    use: BUTTON,
  },
  {
    case: "a router link with a spread it can't read",
    text: "import { Link } from 'react-router-dom'\nimport { makeProps } from './props'\nexport const A = () => <Link to=\"/runs\" {...makeProps()}>Runs</Link>\n",
    line: 3,
    what: "props spread from `makeProps()`, which it can't read",
    use: BUTTON,
  },
  {
    case: 'a listed attribute inside a nested spread',
    text: UI + "const props = { 'aria-expanded': true }\nexport const A = () => <Button {...{ ...props }}>More</Button>\n",
    line: 3,
    what: 'aria-expanded set by hand',
    use: 'Disclosure',
  },
  {
    case: "a React Aria hook's props inside a nested spread",
    text: "import { useButton } from 'react-aria'\nexport function A() {\n  const { buttonProps } = useButton({}, null as never)\n  const props = { ...buttonProps }\n  return <div {...props}>Go</div>\n}\n",
    line: 5,
    what: 'a control made with a React Aria hook on a plain element',
    use: BUTTON,
  },
  {
    case: 'a React Aria hook from a namespace import',
    text: "import * as aria from 'react-aria'\nexport function A() {\n  const { buttonProps } = aria.useButton({}, null as never)\n  return <div {...buttonProps}>Go</div>\n}\n",
    line: 4,
    what: 'a control made with a React Aria hook on a plain element',
    use: BUTTON,
  },
  {
    case: "a role it can't read, in a spread object",
    text: "import { pickRole } from './roles'\nconst props = { role: pickRole() }\nexport const A = () => <div {...props} />\n",
    line: 3,
    what: "a role it can't read (`role: pickRole()`)",
    use: BUTTON,
  },
  {
    case: 'a control role chosen in a spread object',
    text: "export const A = ({ on }: { on: boolean }) => {\n  const props = { role: on ? 'switch' : undefined }\n  return <span {...props} />\n}\n",
    line: 3,
    what: "role: 'switch' set by hand",
    use: 'Switch',
  },
]

for (const c of FAILING) {
  test(`fails on ${c.case}, naming the file, the line and the control to use`, async () => {
    const file = `${FE}pages/Case.tsx`
    const { status, out } = await runOn({ [file]: (c.pre ?? '') + c.text })
    const line = c.line + (c.pre ? c.pre.split('\n').length - 1 : 0)
    assert.equal(status, 1, out)
    assert.ok(out.includes(`${file}:${line}  ${c.what}`), out)
    assert.ok(out.includes(`Use ${c.use}`), out)
  })
}

const PASSING = {
  // A shared part given buttonVariants for its look is not a link.
  [`${FE}components/Bell.tsx`]: UI + [
    'export const B = ({ on }: { on: boolean }) => (',
    '  <>',
    "    <PopoverPanel trigger={<span>Bell</span>} triggerClassName={buttonVariants({ variant: 'ghost', size: 'icon' })}>Hi</PopoverPanel>",
    "    <ToggleButton pressed={on} onPressedChange={() => {}} className={buttonVariants({ variant: 'ghost' })}>Pin</ToggleButton>",
    '  </>',
    ')',
  ].join('\n'),
  // Markup in comments and strings is not markup.
  [`${FE}pages/Words.tsx`]: [
    '// A <button> here used to be a <table>; role="button" and aria-expanded too.',
    "const s = '<select> and <input type=\"url\">'",
    'export const W = () => <p>Use a {s} with role="button" in the text.</p>',
  ].join('\n'),
  // Props a shared helper made, a component passing on its own props, and
  // React Aria hooks with no control role.
  [`${FE}pages/Spreads.tsx`]: UI + [
    "import { mergeProps, useMove } from 'react-aria'",
    'export function S({ open, setOpen, ...rest }: { open: boolean; setOpen: (v: boolean) => void }) {',
    '  const split = useSplitDisclosure({ expanded: open, onExpandedChange: setOpen })',
    '  const details = useRowDetails({ expanded: open, onToggle: () => setOpen(!open) })',
    '  const { moveProps } = useMove({})',
    '  return (',
    '    <>',
    '      <Button ref={split.triggerRef} {...split.triggerProps}>More</Button>',
    '      <Button {...details.triggerProps}>Show</Button>',
    '      <div {...details.panelProps} {...rest} />',
    '      <div {...mergeProps(moveProps, { onKeyDown: () => {} })} />',
    '      <Button {...(open ? split.triggerProps : {})}>Again</Button>',
    '    </>',
    '  )',
    '}',
  ].join('\n'),
  // A role chosen from fixed words that aren't controls, and router links
  // whose class is a function of isActive or a local helper's result.
  [`${FE}pages/Readable.tsx`]: [
    "import { Link, NavLink } from 'react-router-dom'",
    "import { cn } from '@/lib/utils'",
    "function tone(ok: boolean) {",
    "  return ok ? 'text-green-700' : 'text-red-700'",
    "}",
    "export const R = ({ isError, ok }: { isError: boolean; ok: boolean }) => (",
    "  <>",
    "    <p role={isError ? 'alert' : 'status'}>Saved</p>",
    "    <NavLink to=\"/a\" className={({ isActive }) => cn('px-2', isActive && 'font-bold')}>A</NavLink>",
    "    <Link to=\"/b\" className={cn('h-5', tone(ok))}>B</Link>",
    "  </>",
    ")",
  ].join('\n'),
  // Inputs no shared control covers.
  [`${FE}pages/Inputs.tsx`]: 'export const I = () => (<><input type="hidden" value="1" /><input type="color" /></>)\n',
  // The shared parts themselves, and tests, are skipped.
  [`${FE}components/ui/plain.tsx`]: 'export const P = () => <button type="button">Go</button>\n',
  [`${FE}pages/__tests__/Thing.test.tsx`]: 'export const T = () => <table><tbody /></table>\n',
}

test('passes on shared parts styled with buttonVariants, comments, strings, readable spreads, other inputs and tests', async () => {
  const { status, out } = await runOn(PASSING)
  assert.equal(status, 0, out)
})

const PRINT = `${FE}print/layouts/Report.tsx`
const printTable = head => `      <table className="w-full border-collapse text-xs">\n        <thead><tr><th>Test</th><th>${head}</th></tr></thead>\n      </table>\n`
const printFile = heads => `export const R = () => (\n  <div>\n${heads.map(printTable).join('')}  </div>\n)\n`
const printList = JSON.stringify({
  exceptions: [
    { file: PRINT, element: 'table', marker: '>Result</th>', reason: 'Print layout.' },
    { file: PRINT, element: 'table', marker: '>Error type</th>', reason: 'Print layout.' },
  ],
})

test('passes on the two approved tables in a print layout', async () => {
  const { status, out } = await runOn({ [PRINT]: printFile(['Result', 'Error type']), [LIST]: printList })
  assert.equal(status, 0, out)
})

test('fails on a third table in the same print layout, though it looks like the others', async () => {
  const { status, out } = await runOn({ [PRINT]: printFile(['Result', 'Error type', 'Duration']), [LIST]: printList })
  assert.equal(status, 1, out)
  // Each table takes three lines after the two that open the file.
  assert.ok(out.includes(`${PRINT}:9  a plain <table>`), out)
})

test('fails on a second use one entry could match', async () => {
  const { status, out } = await runOn({ [PRINT]: printFile(['Result', 'Error type', 'Result']), [LIST]: printList })
  assert.equal(status, 1, out)
  assert.ok(out.includes(`${PRINT}:9  a plain <table>`), out)
})

test('fails on a second table on the same line as an approved one', async () => {
  const oneLine = `export const R = () => (\n  <div><table><thead><tr><th>Result</th></tr></thead></table><table><thead><tr><th>Result</th></tr></thead></table></div>\n)\n`
  const list = JSON.stringify({ exceptions: [{ file: PRINT, element: 'table', marker: '>Result</th>', reason: 'Print layout.' }] })
  const { status, out } = await runOn({ [PRINT]: oneLine, [LIST]: list })
  assert.equal(status, 1, out)
  assert.ok(out.includes(`${PRINT}:2  a plain <table>`), out)
})

test('fails on an entry that approves nothing', async () => {
  const { status, out } = await runOn({ [PRINT]: printFile(['Result']), [LIST]: printList })
  assert.equal(status, 1, out)
  assert.ok(out.includes(`${PRINT}  table  ">Error type</th>"`), out)
})

test('takes its advice from the table in AGENTS.md, so a changed row changes the message', async () => {
  const before = '| Rows of data | `Table` (`components/ui/table`)'
  assert.ok(AGENTS.includes(before), 'the Table row moved; update this test')
  const changed = AGENTS.replace(before, '| Rows of data | `Table` (`components/ui/table`, the grid with sorting)')
  const { out } = await runOn({ [`${FE}pages/T.tsx`]: 'export const T = () => <table />\n' }, { agents: changed })
  assert.ok(out.includes('Use Table (components/ui/table, the grid with sorting)'), out)
})

test("fails when a family's Use entry is gone from the table, though its name is still in the prose", async () => {
  const lines = AGENTS.split('\n')
  // The prose keeps naming it, so a search for the name alone would pass.
  const without = lines.filter(l => !l.startsWith('| Rows of data | `Table`')).join('\n') + '\nRows of data go in the shared `Table`.\n'
  assert.notEqual(without, AGENTS)
  assert.ok(without.includes('`Table`'), 'the prose still names Table')
  const { status, out } = await runOn({ [`${FE}pages/Ok.tsx`]: 'export const O = () => <p>Fine</p>\n' }, { agents: without })
  assert.equal(status, 1, out)
  assert.ok(out.includes('no row whose Use starts with: `Table`'), out)
})

test('the repo itself passes', () => {
  const r = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stdout + r.stderr)
})
