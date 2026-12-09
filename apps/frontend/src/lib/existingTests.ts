/**
 * A team's existing tests as a source of proposed tests: the words of Add
 * existing tests, and what a zip's row says about the tests that got no
 * proposed test.
 *
 * The words are here because the Sources row's button, the dialog's title
 * and the empty state's link all use them, so renaming the button is a
 * one-line change. In `lib/` because both a shared component (the empty
 * state) and a Tests page component use them. The rest is pure, so the
 * grouping and the wording are pinned without rendering the list.
 */
import type { ReferenceDoc, ReferenceDocPart } from '@/types'

/** The button's label, wherever it shows. */
export const ADD_EXISTING_TESTS_LABEL = 'Add existing tests'

/** Shown beside the feature's title in the dialog and the empty state,
 * with a Beta badge. The help page says the same. */
export const ADD_EXISTING_TESTS_BETA_NOTE =
  'Works best for simple tests that are self-contained and do not use shared helper files.'

/** The button's tooltip, as the other source buttons have one. */
export const ADD_EXISTING_TESTS_TIP =
  'Add a zip of your Playwright tests. Each test becomes a proposed test, which keeps its checks where it can. Your code is read, never run.'

/** The tests of a zip that got no proposed test, in the suite's order. A test
 * split into its signed-in and signed-out halves is one test here, counted and
 * listed once, whichever half got none. */
export function notProposedParts(doc: Pick<ReferenceDoc, 'parts'>): ReferenceDocPart[] {
  const seen = new Set<string>()
  return (doc.parts ?? []).filter((p) => {
    if (!p.unreadReason) return false
    const key = p.sourceTest ? `${p.sourceTest.file}#${p.sourceTest.block ?? ''}` : p.id
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** What a zip's row says it proposes: one proposed test for each test or
 * test file, and two for one that a read found runs signed in and signed out,
 * said only where one did. */
export function proposesSentence(doc: Pick<ReferenceDoc, 'parts' | 'proposePer'>): string {
  const split = (doc.parts ?? []).some(p => p.sourceTest?.signedIn !== undefined)
  return `One proposed test for each ${doc.proposePer === 'file' ? 'test file' : 'test'}${split ? ', two where it runs signed in and signed out' : ''}`
}

/** The reader before this one took an import it couldn't place for an
 * installed package, in silence, so any zip it read may be missing checks. */
const OLDER_READER = 'playwright-suite@1'

/** Whether a zip's row says "Check this source": some of its tests may be
 * missing, or missing checks. The one place that decides it, so a new
 * cause is one more line here and no new words on the row. */
export function needsCheck(
  doc: Pick<ReferenceDoc, 'parts' | 'importsUnsure' | 'extractorVersion'>,
): boolean {
  return notProposedParts(doc).length > 0
    || Boolean(doc.importsUnsure)
    || (doc.parts ?? []).some(p => p.codeLeftOut)
    || doc.extractorVersion === OLDER_READER
}

/** A part with no test of its own is a whole file, whether each file was
 * asked to be one proposed test or its tests couldn't be told apart. How
 * many tests it holds isn't known, so it is never counted as one test. */
function isWholeFile(part: ReferenceDocPart): boolean {
  return part.sourceTest?.block === undefined
}

/** "32 tests and 1 test file couldn't be turned into proposed tests.",
 * leaving out a count of none. `soFar` while the read isn't over. */
export function notProposedSentence(parts: readonly ReferenceDocPart[], { soFar }: { soFar: boolean }): string {
  const files = parts.filter(isWholeFile).length
  const tests = parts.length - files
  const counts = [
    ...(tests > 0 ? [`${tests} ${tests === 1 ? 'test' : 'tests'}`] : []),
    ...(files > 0 ? [`${files} ${files === 1 ? 'test file' : 'test files'}`] : []),
  ]
  return `${counts.join(' and ')} couldn't be turned into ${parts.length === 1 ? 'a proposed test' : 'proposed tests'}`
    + `${soFar ? ' so far' : ''}.`
}

/** One file of the tests that got no proposed test. */
export interface NotProposedFile {
  file: string
  /** Listed as one, with no tests of its own to name. */
  wholeFile: boolean
  /** How many of its tests are listed; 0 for a whole file. */
  tests: number
  /** Each different reason once, with the tests it goes for. */
  reasons: Array<{ reason: string; tests: Array<{ id: string; name: string }> }>
}

/** The tests that got no proposed test, by file, each file where it first
 * appears, and by reason within a file. By file and not by reason first:
 * the model words most reasons itself, so one cause comes back in many
 * wordings, and grouping by it would make a group of nearly every test. */
export function notProposedByFile(parts: readonly ReferenceDocPart[]): NotProposedFile[] {
  const files = new Map<string, NotProposedFile>()
  for (const part of parts) {
    const path = part.sourceTest?.file ?? part.title
    const file = files.get(path) ?? { file: path, wholeFile: false, tests: 0, reasons: [] }
    files.set(path, file)
    const text = part.unreadReason ?? ''
    let reason = file.reasons.find(r => r.reason === text)
    if (!reason) {
      reason = { reason: text, tests: [] }
      file.reasons.push(reason)
    }
    const block = part.sourceTest?.block
    if (block === undefined) {
      file.wholeFile = true
      continue
    }
    file.tests += 1
    const title = part.sourceTest?.title
    // A test with no title is named by its place in the file.
    reason.tests.push({ id: part.id, name: title ? `“${title}”` : `Test ${block + 1}` })
  }
  return [...files.values()]
}
