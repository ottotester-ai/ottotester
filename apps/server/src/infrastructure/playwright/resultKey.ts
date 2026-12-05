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

/** The script a result belongs to, by its file and title. Undefined when
 * it isn't in the map. */
export function scriptIdForResult(
  scriptIdByKey: { get(key: string): string | undefined } | Readonly<Record<string, string>>,
  file: string,
  title: string,
): string | undefined {
  const get = (key: string): string | undefined =>
    typeof (scriptIdByKey as { get?: unknown }).get === 'function'
      ? (scriptIdByKey as { get(key: string): string | undefined }).get(key)
      : Object.prototype.hasOwnProperty.call(scriptIdByKey, key) ? (scriptIdByKey as Record<string, string>)[key] : undefined
  return get(resultKeyOf(file, title))
}
