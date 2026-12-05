/**
 * The names a run's own files may use inside its folder: the run id, an
 * own copy's id (ADR 0041) and a pass name. The one set of rules, for the
 * hand-on files and the data route (`application/fixtures/runtime.ts`,
 * which re-exports them) and for each test's cleanup evidence
 * (`cleanupOutcome.ts`), so a name one accepts is one the others can use,
 * and none can point outside the run folder.
 *
 * In `infrastructure/` because the cleanup evidence reader lives here, and
 * it can't import `application/`; the application side imports these.
 */
import path from 'node:path'

/** A run id or a copy id (the id of the test an own copy is for): both are
 * UUIDs, so longer than a pass name. */
export const RUN_OR_COPY_ID = /^[A-Za-z0-9-]{1,64}$/

/** A pass name the run accepts: what the heal loop sends (`heal-<n>`). */
export const RUN_PASS_NAME = /^[A-Za-z0-9-]{1,32}$/

/** The name of a run's first pass, the run step, when no pass is named. */
export const FIRST_PASS_NAME = 'first'

/** The one folder in a run folder that test code may write: every output
 * Playwright and the browser tool make (results, reports, traces, row
 * reports, sign-in state, cleanup evidence, handed-on values). The rest of
 * the run folder is the server's (`testUser.ts`). */
export const RUN_OUTPUT_FOLDER = 'out'

/** The link the server keeps in a run folder for specs saved before the
 * output folder existed, which write sign-in state to `.auth/<role>.json`
 * beside the config. It points into the output folder, and is the
 * server's: test code can neither remove it nor point it elsewhere. The
 * server never reads through it (`readOutputFile` reads `out/.auth`). */
export const SIGN_IN_STATE_LINK = '.auth'

/** The names at the top of a run folder that lead where test code may
 * write: the output folder, and the link into it. */
const RESERVED_RUN_NAMES: readonly string[] = [RUN_OUTPUT_FOLDER, SIGN_IN_STATE_LINK]

/**
 * Whether a path relative to a run folder starts in a place test code may
 * write (`out/` or `.auth/`), in any letter case, with either slash, and
 * with `./` or repeated slashes: a file system may treat all of those as
 * one name. A test's file there could be a link test code left, so the
 * one rule serves the save check, the run's early check and the spec
 * writer. A nested folder of that name (`tests/out/`) is the server's,
 * and allowed.
 */
export function isReservedRunPath(rel: string): boolean {
  const first = path.posix.normalize(rel.trim().replace(/\\/g, '/')).split('/')[0]
  return RESERVED_RUN_NAMES.includes(first.toLowerCase())
}

/** The output folder of the run folder `runDir`. The one place its path
 * is made, so no reader or writer can disagree about it. */
export function runOutputDir(runDir: string): string {
  return path.join(runDir, RUN_OUTPUT_FOLDER)
}
