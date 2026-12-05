/**
 * The one spec file in a run folder that OttoTester keeps for itself: the
 * page the planner and the test writer start from (the seed). No test may
 * be saved with it, and it is deleted before the run step, so a person's
 * test is never mistaken for it, whatever the test is called.
 *
 * Here beside the model, with the other rules about one stored field,
 * because four layers read it: the schema and the repository refuse the
 * path, the run folder writes the file, and the Playwright layer leaves it
 * out of the results. Telling the seed apart by a marker at an ordinary
 * name was rejected: a person's test and the seed would then overwrite
 * each other.
 *
 * A name a test is given never turns into this path: `specFileFor` makes
 * one from letters, digits and hyphens only.
 *
 * The other rule about the same field lives here too: a test's file must
 * stay inside the folder it is written to (`isSafeRelpath`), and out of
 * the places test code may write (`isReservedRunPath`), so a link it
 * leaves there can't be where a spec goes. The run
 * folder writes specs at it and the git mirror files tests by it, so one
 * copy of the rule serves the schema, the repository and the mirror.
 */
import * as path from 'path'
import { isReservedRunPath, RUN_OUTPUT_FOLDER, SIGN_IN_STATE_LINK } from '@server/infrastructure/playwright/runFolderNames.js'

/** The seed's file name, under `tests/`. */
export const SEED_SPEC_FILE = '_ottotester-seed.spec.ts'

/** The seed's path, from the run folder. */
export const SEED_SPEC_PATH = `tests/${SEED_SPEC_FILE}`

/** Whether a test's file is the seed's own path, in any letter case and
 * with either slash: a file system may treat all of those as one file. */
export function isReservedSpecFile(file: unknown): boolean {
  if (typeof file !== 'string') return false
  return path.posix.normalize(file.trim().replace(/\\/g, '/')).toLowerCase() === SEED_SPEC_PATH
}

/** What a refused save says. */
export const RESERVED_SPEC_FILE_MESSAGE =
  `OttoTester keeps the file ${SEED_SPEC_PATH} for itself, so a test can't be saved with that file. Give the test another file name.`

/** Whether a relative path names a file inside the folder it is joined
 * to: not empty, not absolute, no drive letter, no `..` part, with either
 * slash, and not a folder (`.` or a trailing slash). A test's file is editable and comes in with imports, so it is
 * never trusted to be safe on its own. */
export function isSafeRelpath(rel: string): boolean {
  if (!rel) return false
  if (path.isAbsolute(rel) || path.posix.isAbsolute(rel) || path.win32.isAbsolute(rel)) return false
  // Drive letters on Windows: `C:foo` resolves drive-relative.
  if (/^[a-zA-Z]:/.test(rel)) return false
  const segments = rel.split(/[\\/]+/)
  if (segments.some(s => s === '..')) return false
  // A folder, not a file: `.`, `./` or a path ending in a slash.
  return segments.some(s => s !== '' && s !== '.') && !/[\\/]$/.test(rel)
}

/** Whether a test's stored file is one it may not have: absolute,
 * climbing out of the run folder, or where test code may write. No file
 * at all is allowed. */
export function isUnsafeSpecFile(file: unknown): boolean {
  if (file === undefined || file === null || file === '') return false
  return typeof file !== 'string' || !isSafeRelpath(file.trim()) || isReservedRunPath(file)
}

/** What a save with an unsafe file says. */
export const UNSAFE_SPEC_FILE_MESSAGE =
  `A test's file must be a path inside the tests folder, such as tests/login.spec.ts. It can't start with / or a drive letter, contain '..', or be in the ${RUN_OUTPUT_FOLDER} or ${SIGN_IN_STATE_LINK} folder, which hold run results.`
