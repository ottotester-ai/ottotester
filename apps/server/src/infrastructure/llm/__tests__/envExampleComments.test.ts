/**
 * `.env.example` is written for the people who download OttoTester.
 *
 * They are developers and testers, so a unit, a range, a default and a
 * file path are what they came for and none of that is jargon. What they
 * cannot resolve is anything about how we built this: an issue number, a
 * slice label, which change moved a default, what the behavior was
 * before some pull request. A reader holding a tarball has no way to look
 * any of it up, and a year later neither have we.
 *
 * **Why a test and not a rule in `CLAUDE.md`.** The rule is already
 * there, and it names a real shipped string as its example of what must
 * never reach a reader: the planner setting that said it "reverts to
 * Slice 2 raw-text injection". That string was still in this file when
 * this guard was written, having survived every review since, including
 * the one that quoted it as the thing not to do. A rule broken
 * continuously since it was written is not enforced by writing it again.
 *
 * **The second rule is about a silent failure, not tidiness.** The local
 * settings merger (`pnpm env:sync`, through `parseEnvExampleRecords`)
 * matches a documented setting with `/^#\s*([A-Z_][A-Z0-9_]*)\s*=(.*)$/`.
 * The `\s*` after the hash means an indented EXAMPLE line parses as a
 * setting. It copies only the first line for each key into a local `.env`,
 * uncommented, so an example written that way ahead of a key's real entry
 * puts the example's value into a developer's `.env` in place of the
 * default, and nothing anywhere fails. No key is both live and commented
 * today. Nothing but this stops one being.
 *
 * Modeled on `readmeSettingNames.test.ts`, which guards `README.md`
 * against a neighboring kind of rot.
 */
import { describe, it, expect } from 'vitest'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

/** Walk up to the repository root, the way the README guard does. */
const REPO_ROOT = path.resolve(import.meta.dirname, '../../../../../..')
const ENV_EXAMPLE = path.join(REPO_ROOT, '.env.example')

const text = await readFile(ENV_EXAMPLE, 'utf8')
const lines = text.split(/\r?\n/)

/** Every line `pnpm env:sync` reads as a setting, and a few more: its
 * matcher in `parseEnvExampleRecords` is this one without the leading
 * `\s*`. This was the matcher of the settings generator this repo once
 * had. It stays because a guard that sees more lines than the thing it
 * guards misses nothing, while one that sees fewer would. */
const COMMENTED = /^\s*#\s*([A-Z_][A-Z0-9_]*)\s*=(.*)$/
const UNCOMMENTED = /^\s*([A-Z_][A-Z0-9_]*)\s*=(.*)$/

/**
 * Things only we can resolve. Each one is a reference a reader holding a
 * download cannot follow.
 *
 * These are deliberately narrow. The job is to remove references nobody
 * outside the team can chase, NOT to ban words that happen to appear in
 * our issue tracker. A guard that forces a worse sentence is worse than
 * no guard, and the first version of this one did exactly that: it
 * rejected "a slice of the network log" and a good sentence was rewritten
 * to get past it.
 */
const LEAKS: ReadonlyArray<{ pattern: RegExp; what: string }> = [
  // Issue and pull request numbers are not checked here: a separate check
  // scans every published file for them, this one included.
  //
  // Case-sensitive on the label letter. "Slice 3B" and "Slice F" are our
  // labels; "a slice of the network log" is ordinary English.
  { pattern: /\b[Ss]lices?\s+(?:\d+[A-Za-z]?|[A-Z])\b/, what: 'a slice label' },
  // Same shape. "Phase 1" is a label; "the commit phase" is English, and
  // this file legitimately uses "phase" for a pipeline phase's trace span.
  { pattern: /\b[Pp]hases?\s+(?:\d+|[A-Z])\b/, what: 'a phase label' },
  { pattern: /\bepics?\b/i, what: 'an epic reference' },
  { pattern: /\bdark[- ]launch/i, what: 'the phrase "dark launch"' },
]

function keysOf(matcher: RegExp): { key: string; line: number }[] {
  const found: { key: string; line: number }[] = []
  lines.forEach((line, i) => {
    const m = line.match(matcher)
    if (m) found.push({ key: m[1]!, line: i + 1 })
  })
  return found
}

const live = keysOf(UNCOMMENTED)
const commented = keysOf(COMMENTED).filter((c) => !UNCOMMENTED.test(lines[c.line - 1]!))

describe('nothing in .env.example needs our issue tracker to read', () => {
  it.each(LEAKS)('carries no line with $what', ({ pattern, what }) => {
    const offenders = lines
      .map((line, i) => ({ line, n: i + 1 }))
      .filter(({ line }) => line.trimStart().startsWith('#') && pattern.test(line))
      .map(({ line, n }) => `  line ${n}: ${line.trim()}`)

    expect(
      offenders,
      `.env.example still has ${offenders.length} line(s) carrying ${what}. `
        + `A reader who downloaded OttoTester cannot resolve any of it.\n${offenders.join('\n')}`,
    ).toEqual([])
  })

  it.each([
    ['# Kill switch. Reverts to Slice 2 behavior.', ['a slice label']],
    ['# Phase 1 of the tracing work.', ['a phase label']],
    ['# Part of the tracing epic.', ['an epic reference']],
    ['# On by default once the dark launch ends.', ['the phrase "dark launch"']],
  ])('catches %s', (planted, expected) => {
    // Every pattern proved to fire on something, so none of them can be
    // passing by never matching anything at all.
    const caught = LEAKS.filter(({ pattern }) => pattern.test(planted)).map((c) => c.what)
    expect(caught).toEqual(expect.arrayContaining(expected))
  })

  it.each([
    '# A compact slice of the network log, one line per call.',
    '# The commit phase ends when every worker has reported.',
    '# Traces carry a phase span and an agent span.',
    '# Set the port to 8090 and the timeout to 30 seconds.',
  ])('leaves ordinary technical English alone: %s', (line) => {
    const caught = LEAKS.filter(({ pattern }) => pattern.test(line))
    expect(caught.map((c) => c.what)).toEqual([])
  })
})

describe('a setting appears once', () => {
  it('names no key twice', () => {
    const counts = new Map<string, number[]>()
    for (const { key, line } of [...live, ...commented]) {
      counts.set(key, [...(counts.get(key) ?? []), line])
    }
    const repeated = [...counts.entries()]
      .filter(([, at]) => at.length > 1)
      .map(([key, at]) => `  ${key} on lines ${at.join(', ')}`)

    expect(
      repeated,
      'A key appears more than once. An example written as `#   KEY=value` parses as a '
        + 'setting to `pnpm env:sync`, which copies only the first one into a local .env, so a '
        + `repeat can replace the real entry with nothing failing.\n${repeated.join('\n')}`,
    ).toEqual([])
  })

  it('never has a key both live and commented', () => {
    const liveKeys = new Set(live.map((l) => l.key))
    const both = commented.filter((c) => liveKeys.has(c.key)).map((c) => `  ${c.key} (line ${c.line})`)

    expect(
      both,
      'A key is both set and documented-as-commented. `pnpm env:sync` copies only the first '
        + `line for a key into a local .env, so the commented one can silently replace a real default.\n${both.join('\n')}`,
    ).toEqual([])
  })

  it('finds the keys it is supposed to be checking', () => {
    // A guard that matched nothing would pass every assertion above.
    expect(live.length).toBeGreaterThan(50)
    expect(commented.length).toBeGreaterThan(50)
  })
})
