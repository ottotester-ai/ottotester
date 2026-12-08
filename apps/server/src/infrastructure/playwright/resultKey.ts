/**
 * A test result's identity in a run: its spec file and its title.
 *
 * One function for every place a run ties a result to its saved script:
 * the manifest the run writes, the reporter that saves each result inside
 * the Playwright process, and the step that writes each script's health.
 * They have to agree exactly, so they share this rather than each building
 * a key. The heal steps' `testKeyOf` and a report's `copyTestKey` build the
 * same pair with this too, from the full path a report gives.
 *
 * The title alone isn't enough. A skip-rest suite runs several saved tests
 * from one bundled file, and two spec files can hold tests with the same
 * title.
 *
 * The file is relative to the run folder with forward slashes, the form a
 * declared file and a parsed result's `file` already have, so the same
 * test gives the same key on Windows and Linux. Imports only `node:path`,
 * so the reporter's bundle can hold it.
 */
import * as path from 'node:path'

/** A spec file as a key's file part: relative to `runDir`, with forward
 * slashes. Takes an absolute path (a Playwright test's `location.file`) or
 * one already relative to the run folder. */
export function runRelativeFile(runDir: string, file: string): string {
  return path.relative(runDir, path.resolve(runDir, file)).split(path.sep).join('/').replace(/\\/g, '/')
}

/** The key of a result from `file` (relative to the run folder) and its
 * title. The NUL between them can't appear in a path or a title. */
export function resultKeyOf(file: string, title: string): string {
  return `${file}\u0000${title}`
}

/** The title part of a `resultKeyOf` key, for a message that names the test. */
export function titleOfResultKey(key: string): string {
  return key.slice(key.indexOf('\u0000') + 1)
}

type ScriptIdMap = { get(key: string): string | undefined; keys(): Iterable<string> } | Readonly<Record<string, string>>

/** The script a result belongs to, by its file and title. Undefined when
 * it isn't in the map. */
export function scriptIdForResult(scriptIdByKey: ScriptIdMap, file: string, title: string): string | undefined {
  return entryOf(scriptIdByKey, resultKeyOf(file, title))
}

/** The script a result the reporter saves belongs to. As
 * `scriptIdForResult`, and when no entry has both the file and the title,
 * the file's entry if the map has exactly one for it: a written test's
 * title can differ from its saved name, and the title Playwright reports
 * is the one that ran. A file with several entries, such as a bundled
 * suite's, still needs the exact title, so one test's result never lands
 * on another's script.
 *
 * For the reporter only. The health write keeps to exact titles, where a
 * data row's tagged result (`Name [row 2]`) must not count as its test's. */
export function scriptIdForReportedResult(scriptIdByKey: ScriptIdMap, file: string, title: string): string | undefined {
  const exact = scriptIdForResult(scriptIdByKey, file, title)
  if (exact !== undefined) return exact
  const prefix = resultKeyOf(file, '')
  let only: string | undefined
  for (const key of keysOf(scriptIdByKey)) {
    if (!key.startsWith(prefix)) continue
    if (only !== undefined) return undefined
    only = key
  }
  return only === undefined ? undefined : entryOf(scriptIdByKey, only)
}

function isMap(m: ScriptIdMap): m is { get(key: string): string | undefined; keys(): Iterable<string> } {
  return typeof (m as { get?: unknown }).get === 'function'
}

function entryOf(m: ScriptIdMap, key: string): string | undefined {
  if (isMap(m)) return m.get(key)
  return Object.prototype.hasOwnProperty.call(m, key) ? (m as Record<string, string>)[key] : undefined
}

function keysOf(m: ScriptIdMap): Iterable<string> {
  return isMap(m) ? m.keys() : Object.keys(m)
}
