/**
 * The harness reaches the engine only over HTTP.
 *
 * **What this stops.** Running engine source inside the backend container.
 * That is how seeding and the plan copy worked: `docker exec
 * ottotester-backend-1 pnpm exec tsx src/scripts/<name>.ts`, then a regular
 * expression over the script's stdout. It bypassed the permission system
 * entirely, and it meant the harness could only ever point at a deployment
 * whose containers you could reach.
 *
 * **What it deliberately allows.** `docker exec` on the APPLICATION UNDER
 * TEST. `run-isolated.mjs` restores the target app's baseline between runs
 * with `docker exec orangehrm ohrm-reset`, and that has nothing to do with
 * the engine. The rule is about reaching into OttoTester, not about
 * containers — a guard that banned `docker exec` outright would fail on the
 * one use that is correct, and the next person would weaken it rather than
 * argue with it.
 *
 * So the pattern is narrow: a container exec whose command runs something
 * under `src/scripts/`.
 *
 * **Widened later** to fail on any path into `apps/server`. The reach that
 * survived the first version was not a container exec: the sweep ran the seeder as a
 * local script through a relative path into the engine's directory. That
 * skipped no permission — the seeder is an API client — but it tied this
 * package to the repository's shape, which is the property the meta is
 * actually about.
 *
 * Spawning a process is still allowed, and a first draft of this widening
 * banned it. `run-isolated.mjs` shells out to reset the application under
 * test and to invoke the CLI, both of which are correct. The rule is about
 * reaching into OttoTester's own tree, not about `child_process`.
 */
import { describe, it, expect } from 'vitest'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'

/** Up out of `packages/bakeoff-cli/src/__tests__` to the package root. */
const PACKAGE_ROOT = path.resolve(import.meta.dirname, '../..')

/**
 * A container exec that runs engine source.
 *
 * Matched across the whole file rather than line by line, because the calls
 * that used to be here spanned three lines — the container on one, the
 * script path on another. A line-scoped check would have passed on every
 * one of them.
 */
const REACHES_IN = /docker[\s\S]{0,200}?src\/scripts\/|exec[\s\S]{0,120}?tsx[\s\S]{0,120}?src\/scripts\/|apps\/server/

async function everyFile(dir = '.'): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(path.join(PACKAGE_ROOT, dir), { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.turbo') continue
    const rel = dir === '.' ? entry.name : `${dir}/${entry.name}`
    if (entry.isDirectory()) out.push(...(await everyFile(rel)))
    else if (/\.(ts|mjs|js)$/.test(entry.name)) out.push(rel)
  }
  return out
}

describe('the harness does not run engine source', () => {
  it('never execs a script inside the engine container', async () => {
    const offenders: string[] = []

    for (const file of await everyFile()) {
      if (file.endsWith('noEngineReach.test.ts')) continue
      const src = await readFile(path.join(PACKAGE_ROOT, file), 'utf8')
      if (REACHES_IN.test(src)) offenders.push(file)
    }

    expect(
      offenders,
      'Call the API instead. Seeding, the plan copy and launching all have '
      + 'endpoints; running engine source in a container skips every permission '
      + 'check and only works where you have shell access.\n\n' + offenders.join('\n'),
    ).toEqual([])
  })

  it('rejects a planted reach, in the shape the code actually used', () => {
    // Both spellings that were here, including the three-line one — a
    // line-scoped check would have missed that entirely.
    const planted = [
      "dockerExec({}, BACKEND, ['pnpm', 'exec', 'tsx', 'src/scripts/seedWorkspace.ts'])",
      "execFileSync('docker', ['exec', c, 'pnpm', 'exec', 'tsx',\n  'src/scripts/copyTestPlan.ts'])",
    ]

    for (const sample of planted) {
      expect(REACHES_IN.test(sample), sample).toBe(true)
    }
  })

  it('allows spawning a process, which is not what the rule is about', () => {
    // `run-isolated.mjs` shells out to reset the target app and to invoke the
    // CLI. Banning `child_process` would fail both, and the next person would
    // weaken the guard rather than argue with it.
    expect(REACHES_IN.test("import { execFileSync } from 'node:child_process'")).toBe(false)
  })

  it('leaves the application under test alone', () => {
    // The one correct `docker exec` in the package. If this ever starts
    // failing, the pattern got greedy rather than the code getting worse.
    const resettingTheTargetApp = "const resetCmd = opt('--reset-cmd', 'docker exec orangehrm ohrm-reset')"

    expect(REACHES_IN.test(resettingTheTargetApp)).toBe(false)
  })

  it('scanned something at all', async () => {
    // The failure mode every guard in this repo has had at least once:
    // passing because it looked at nothing.
    const files = await everyFile()

    expect(files.length).toBeGreaterThan(5)
    expect(files).toContain('run-matrix.mjs')
  })
})
