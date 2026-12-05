/**
 * The virus check on every file a test downloads: adds the download
 * watcher from `tests/downloads.ts` to every spec of a run.
 *
 * Applied to the run folder's copy of each spec at execute time, never the
 * stored script, so a saved test stays as written and every run type is
 * covered: every execution goes through `runPlaywright`, which calls
 * `applyDownloadWatch` on every run. The watcher itself, and the scan it
 * sends each file to, live in the helper file (`DOWNLOAD_HELPER_SOURCE`
 * in `application/fixtures/runtime.ts`), written beside the specs by both
 * run-folder writers.
 *
 * Lives beside `interTestPause.ts`, which adds its hook the same way, and
 * not in `application/scriptProcessing`, so the infrastructure-layer
 * executor can apply it without importing upward. Not inside
 * `interTestPause.ts`: that file paces a run, a different job that only
 * some runs ask for.
 */
import * as fs from 'fs'
import * as path from 'path'

/** Marker comment so the addition is idempotent: a spec swept again on a
 * later `runPlaywright` call (multi-row passes, the heal check pass, the
 * cleanup step) isn't given the watcher twice. */
export const DOWNLOAD_WATCH_MARKER = '@ottotester:download-watch'

/** The helper file every spec imports the watcher from, under `tests/`. */
const HELPER_FILE = 'downloads.ts'

/** What the watcher adds at the end of a spec. Fixed text, so
 * `removeDownloadWatch` takes off exactly this and nothing else. */
const TAIL =
  `\n// ${DOWNLOAD_WATCH_MARKER}: check every file this spec's tests download for viruses.\n` +
  `checkDownloads()\n`

/** What the watcher adds before a spec's first statement, for any depth. */
const START = /import \{ watchDownloads, checkDownloads \} from '(?:\.\/|(?:\.\.\/)+)downloads'; watchDownloads\(\); /

/** Where a spec's first statement starts: past blank lines and the
 * comments at the top, where the provenance header and the markers that
 * tell a stand-in or a setup seed from a real script live. Readers find
 * those only at the very start of the file, so nothing goes before them. */
function firstStatementAt(code: string): number {
  let i = 0
  for (;;) {
    while (i < code.length && /\s/.test(code[i])) i++
    if (code.startsWith('//', i)) {
      const lineEnd = code.indexOf('\n', i)
      if (lineEnd < 0) return code.length
      i = lineEnd + 1
    } else if (code.startsWith('/*', i)) {
      const commentEnd = code.indexOf('*/', i + 2)
      if (commentEnd < 0) return code.length
      i = commentEnd + 2
    } else {
      return i
    }
  }
}

/**
 * Add the watcher to one spec's source. Pure and idempotent, and undone
 * exactly by `removeDownloadWatch`. `specRel` is the spec's path under
 * `tests/`, with either separator; it decides how far up the import
 * climbs, so a spec in `tests/_fixtures/` imports `../downloads`.
 *
 * Playwright runs a file's hooks in the order they were added, inner
 * groups first for teardown. So the watcher starts right before the
 * spec's first statement, on that statement's own line, before any of the
 * spec's own hooks are added, and the check is added at the end, after
 * all of them: a file a setup hook or a teardown hook downloads is checked
 * too. No line is added before the end, so every line number in a failure
 * still matches the stored script, and the comments at the top stay at
 * the top. The import is hoisted like any other, so the call runs once
 * every import is loaded.
 */
export function injectDownloadWatch(code: string, specRel: string): string {
  if (code.includes(DOWNLOAD_WATCH_MARKER)) return code
  const depth = specRel.split(/[\\/]/).filter(Boolean).length - 1
  const from = depth > 0 ? '../'.repeat(depth) + 'downloads' : './downloads'
  const start = `import { watchDownloads, checkDownloads } from '${from}'; watchDownloads(); `
  const at = firstStatementAt(code)
  return code.slice(0, at) + start + code.slice(at) + TAIL
}

/**
 * Take the watcher back out of a spec: the exact text `injectDownloadWatch`
 * added, and nothing else, so the result is the spec as it was stored. Run
 * on every script an agent saves from the run folder, and on the run copy
 * before the healer edits it: the watcher belongs to the run, never to the
 * saved test. A spec without the watcher comes back unchanged.
 */
export function removeDownloadWatch(code: string): string {
  let out = code.endsWith(TAIL) ? code.slice(0, -TAIL.length) : code
  out = out.replace(START, '')
  return out
}

/**
 * Add the watcher to every `*.spec.ts` under `<runDir>/tests`. Fails, in
 * plain words, when there are specs but no helper file: every spec would
 * then fail to load, and the run would report no tests at all instead of
 * saying why.
 */
export function applyDownloadWatch(runDir: string): void {
  const testsDir = path.join(runDir, 'tests')
  let entries: string[]
  try {
    entries = fs.readdirSync(testsDir, { recursive: true }) as string[]
  } catch {
    return
  }
  const specs = entries.filter(rel => rel.endsWith('.spec.ts'))
  if (specs.length === 0) return
  if (!fs.existsSync(path.join(testsDir, HELPER_FILE))) {
    throw new Error(
      `The run folder has no tests/${HELPER_FILE}, which checks downloaded files for viruses, so its tests can't run.`,
    )
  }
  for (const rel of specs) {
    const abs = path.join(testsDir, rel)
    const code = fs.readFileSync(abs, 'utf-8')
    const next = injectDownloadWatch(code, rel)
    if (next !== code) fs.writeFileSync(abs, next)
  }
}
