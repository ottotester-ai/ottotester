/**
 * The one place both agents run deterministic source rewrites.
 *
 * The generator has always run a chain of string transforms on a spec
 * before its typecheck gate — `ensureHelperImports`, then
 * `parameterizePlannedValues`. The healer ran none of them: whatever the
 * heal agent wrote went to disk unprocessed, so every protection in that
 * chain applied to generated code and silently exempted healed code. A
 * heal could reintroduce exactly the defect a transform existed to
 * prevent, and nothing noticed.
 *
 * This wraps the chain so both agents call one thing. A transform added
 * here from now on protects both automatically, instead of protecting one
 * and being remembered for the other — being remembered is what failed.
 *
 * NOT the linter. `lintRunScripts` is a separate whole-run pass over the
 * run directory before execution; folding it in here would run it twice
 * per script and move when its rewrites land. This covers SOURCE rewrites
 * only — pure string in, pure string out, no I/O.
 *
 * The contract is deliberately tighter than the transforms it wraps:
 * `parameterizePlannedValues` returns `null` for a no-op, and the
 * generator's old inline sequence carried a null-check per transform.
 * Here `code` is ALWAYS the current source, changed or not, so neither
 * caller writes a null-check; `changed` decides whether to write to disk;
 * `stats` is what a bounded log line reads — a transform name mapped to a
 * count, never a selector or value.
 */
import type { IPlannedDataField } from '@server/db/models/plannedDataField.js'
import { ensureHelperImports } from './ensureHelperImports.js'
import { parameterizePlannedValues } from './parameterizePlannedValues.js'
import { parameterizeTypedValues } from './parameterizeTypedValues.js'
import { parameterizeUrlValues } from './parameterizeUrlValues.js'
import { rewriteRoleAsTagSelectors } from './rewriteRoleAsTagSelectors.js'
import { alignFirstGoto, relativizeAppAddresses } from './sanitizeGotoUrls.js'
import { removeRunOnlyCode } from '@server/infrastructure/playwright/runOnlyCode.js'

export interface SourceRewriteContext {
  /** The spec's path relative to the run dir — `ensureHelperImports`
   * needs it to compute the import specifier. */
  file: string
  /** The plan's data fields, if any. `parameterizePlannedValues` reads
   * them; absent or empty is fine and means that transform no-ops. */
  plannedDataFields?: ReadonlyArray<IPlannedDataField>
  /** The URL the plan's first step names (`planStartUrl`). Absent when it
   * names none; the first-goto check then only repairs a goto that lands
   * on the site root. */
  planStartUrl?: string
  /** The run's address (`runAppAddress`), which a relative goto and
   * `appUrl` resolve against. Absent means the first-goto check cannot run
   * and is skipped. */
  baseUrl?: string
  /** The variant's saved address. With `baseUrl`, the two addresses whose
   * pages a saved test names by path (`relativizeAppAddresses`). */
  variantAddress?: string
  /** The test's own id. Turns on the typed-value rewrite
   * (`parameterizeTypedValues`), which needs it for a `readData` call the
   * spec lacks. Left out for a sign-in helper, which has no Test Data. */
  testCaseId?: string
  /** The test's Test Data as it stands, by column name (`findBoundValues`),
   * so a typed value already in it reads its column instead of a new one. */
  testDataValues?: Readonly<Record<string, string>>
  /** Saved sign-in values, which never become Test Data. */
  secretValues?: ReadonlyArray<string>
  /** Fields found for this test on an earlier attempt or pass, not yet on
   * its plan. The typed-value rewrite reads them like planned fields, so a
   * value typed again keeps its key, and so does the URL-value rewrite, which
   * looks only in checks on the page's address. Never given to the
   * planned-value swap, which swaps a value wherever it is quoted, a test's title
   * included: a found field is swapped only where the typed-value rewrite
   * puts it. */
  foundDataFields?: ReadonlyArray<IPlannedDataField>
}

export interface SourceRewriteResult {
  /** The rewritten source. Always the current text — equal to the input
   * when nothing changed — so callers never null-check. */
  code: string
  /** True when `code` differs from the input, i.e. worth writing to disk. */
  changed: boolean
  /** Per-transform fire count, for a bounded log line. Keys are transform
   * names; values are how many times each fired. Never carries a selector,
   * a value, or any page text. */
  stats: Record<string, number>
  /** Fields the typed-value rewrite made for values the spec typed that
   * no planned field or Test Data column held. The caller saves them on
   * the test's plan and gives them columns; until then the spec's
   * `data.<key>` for them reads nothing. Empty when none. */
  addedDataFields: IPlannedDataField[]
}

export function applySourceRewrites(
  source: string,
  ctx: SourceRewriteContext,
): SourceRewriteResult {
  const stats: Record<string, number> = {}
  let code = source

  // What the executor adds to a run copy (the download watcher, and the
  // pause between tests on a paced run) belongs to the run, never to the
  // saved script. Taken off first, so nothing below sees it and nothing an
  // agent saves keeps it.
  const stored = removeRunOnlyCode(code)
  if (stored !== code) {
    stats.runOnlyCodeRemoved = 1
    code = stored
  }

  // Order preserved from the generator's inline sequence: the import must
  // land before the parameterization, whose swapped `data.<key>`
  // references rely on the `readData` import being present.
  const withImport = ensureHelperImports(code, ctx.file)
  if (withImport !== code) {
    stats.sharedSetImport = 1
    code = withImport
  }

  const paramCode = parameterizePlannedValues(code, ctx.plannedDataFields)
  if (paramCode !== null && paramCode !== code) {
    stats.parameterizedValues = 1
    code = paramCode
  }

  // A value typed as fixed text that the plan didn't name becomes a field
  // of its own, after the planned values had their turn. It may add the
  // `data` read, which needs its import, and once the read is there the
  // planned-value swap can do what it skipped for want of one: for the
  // planned fields only. A found field stays where this rewrite put it.
  let addedDataFields: IPlannedDataField[] = []
  if (ctx.testCaseId) {
    const typed = parameterizeTypedValues(code, {
      testCaseId: ctx.testCaseId,
      plannedDataFields: [...(ctx.plannedDataFields ?? []), ...(ctx.foundDataFields ?? [])],
      testDataValues: ctx.testDataValues,
      secretValues: ctx.secretValues,
    })
    if (typed.code !== code) {
      stats.typedValues = typed.swapped
      addedDataFields = typed.added
      code = ensureHelperImports(typed.code, ctx.file)
      const again = parameterizePlannedValues(code, ctx.plannedDataFields)
      if (again !== null) code = again
    }
  }

  // `locator('<aria-role>')` was the author meaning a role and
  // reaching for the wrong API. Rewrite to `getByRole`. Deterministic,
  // declines when unsure; the count is safe to log, the selector is not.
  const roleRewrite = rewriteRoleAsTagSelectors(code)
  if (roleRewrite.count > 0) {
    // Per-role keys, e.g. `role:definition`, so the bounded log names the
    // role and its count (AC8) — role tokens are a fixed vocabulary, never
    // a selector or page text. Prefixed so they cannot collide with a
    // transform name.
    for (const [role, num] of Object.entries(roleRewrite.byRole)) {
      stats[`role:${role}`] = num
    }
    code = roleRewrite.code
  }

  // The first goto must open the page the plan starts on. A model can
  // explore from the right page and still write `goto('/')`, which drops
  // any path in the base URL. Count only; the URL is never logged.
  const firstGoto = alignFirstGoto(code, { planStartUrl: ctx.planStartUrl, baseUrl: ctx.baseUrl })
  if (firstGoto.changed) {
    stats.firstGoto = 1
    code = firstGoto.code
  }

  // A saved test names pages of the app by path, so the run supplies the
  // address. After the first-goto check, whose full URL this turns into
  // `appUrl` too. Count only; no address is logged.
  const relative = saveAppAddressesAsPaths(code, ctx.file, [ctx.variantAddress, ctx.baseUrl])
  if (relative.count > 0) {
    stats.appAddress = relative.count
    code = relative.code
  }

  // A value of the test's data in a check on the page's address reads its
  // field. Last, after the address rewrites, which need plain text: an
  // address it has taken apart is no longer one they know. Its call may be
  // the spec's first use of the helper, so the import goes in after it.
  const urlValues = parameterizeUrlValues(code, {
    fields: [...(ctx.plannedDataFields ?? []), ...(ctx.foundDataFields ?? []), ...addedDataFields],
    testCaseId: ctx.testCaseId,
  })
  if (urlValues.count > 0) {
    stats.urlValues = urlValues.count
    code = ensureHelperImports(urlValues.code, ctx.file)
  }

  return { code, changed: code !== source, stats, addedDataFields }
}

/**
 * The app-address step of `applySourceRewrites` on its own:
 * `relativizeAppAddresses`, then the `appUrl` import. Also what the startup
 * pass runs on tests saved before this step existed, so both save the same
 * thing.
 */
export function saveAppAddressesAsPaths(
  source: string,
  file: string,
  addresses: ReadonlyArray<string | undefined>,
): { code: string; count: number } {
  const relative = relativizeAppAddresses(source, addresses)
  if (relative.count === 0) return { code: source, count: 0 }
  return { code: ensureHelperImports(relative.code, file), count: relative.count }
}
