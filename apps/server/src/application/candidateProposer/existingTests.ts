/**
 * A team's existing Playwright tests as a source of proposed tests: read
 * from a zip of the suite's folder, saved as a reference document whose
 * parts are its tests, and read by the proposer one test at a time, so
 * every existing test becomes one proposed test with every check it makes.
 *
 * Two operations, both callable without a route or a screen, so another
 * way in (an MCP tool) gets the same rules:
 *
 *   - `previewExistingTests`: read the zip and say what adding it would
 *     propose, saving nothing.
 *   - `addExistingTests`: save the document and its files, and queue its
 *     read.
 *
 * Nothing here runs the team's code: `readSuiteForProposals` reads the
 * files as text. Lives in the proposer module because adding a source of
 * proposed tests is what it is for; the suite reading is Playwright
 * knowledge, in `infrastructure/playwright/suiteReader.ts`.
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  PART_TITLE_MAX,
  REFERENCE_DOC_ORIGINAL_SIZE_TOTAL_CAP,
  REFERENCE_DOC_TEXT_TOTAL_CAP,
  UNREAD_REASON_MAX,
  type IReferenceDoc,
  type IReferenceDocPart,
  type ProposePer,
} from '@server/db/models/Application.js'
import * as applicationRepo from '@server/domain/applications/applicationRepository.js'
import { deleteReferenceDocFiles, saveReferenceDocFiles } from '@server/domain/applications/referenceDocFiles.js'
import {
  ExportTooLargeError,
  LockedZipError,
  NotAnExportError,
  WrongPassphraseError,
  openExport,
} from '@server/infrastructure/git/repoArchive.js'
import {
  SuiteReadRefused,
  findConfigs,
  isCodeFile,
  openSuite,
  readSuiteForProposals,
  suiteFolder,
  testBlocksIn,
  type SuiteForProposals,
} from '@server/infrastructure/playwright/suiteReader.js'
import { checksIn, type CodeCheck } from '@server/application/scriptProcessing/keptChecks.js'
import { importLimits } from '@server/application/testCopy/importTests.js'
import { enqueueProposerForReferenceDoc } from './enqueue.js'

/** The tag on a document read by this module, for its `extractorVersion`.
 * `@1` took an import it couldn't place for a package, in silence, and
 * saved neither the zip's top folder nor its `package.json` files, so a
 * document with that tag may be missing checks. The frontend's
 * `needsCheck` reads it. */
export const EXISTING_TESTS_READER = 'playwright-suite@2'

/** Why existing tests couldn't be added. The message is plain and says
 * what to do; `code` tells a caller which it was. */
export class ExistingTestsRefused extends Error {
  constructor(
    message: string,
    readonly code: 'notAZip' | 'locked' | 'tooLarge' | 'noTests' | 'textCap' | 'notFound',
  ) {
    super(message)
    this.name = 'ExistingTestsRefused'
  }
}

/** Open a suite's zip and read it. Throws {@link ExistingTestsRefused}. */
async function readZip(zip: Uint8Array): Promise<SuiteForProposals> {
  const { maxUnpackedBytes } = importLimits()
  let files: Map<string, Buffer>
  try {
    files = await openExport(zip, undefined, { maxUnpackedBytes })
  } catch (err) {
    if (err instanceof NotAnExportError) {
      throw new ExistingTestsRefused("This file isn't a zip. Zip the folder that holds your tests, and add that.", 'notAZip')
    }
    if (err instanceof LockedZipError || err instanceof WrongPassphraseError) {
      throw new ExistingTestsRefused('This zip is locked with a passphrase. Zip the folder again without one, and add that.', 'locked')
    }
    if (err instanceof ExportTooLargeError) {
      throw new ExistingTestsRefused(
        `This zip unpacks to more than ${Math.round(maxUnpackedBytes / (1024 * 1024))} MB, more than this install takes. Leave out what the tests don't need, such as node_modules, and zip it again.`,
        'tooLarge',
      )
    }
    throw err
  }
  try {
    return readSuiteForProposals(files)
  } catch (err) {
    if (err instanceof SuiteReadRefused) throw new ExistingTestsRefused(err.message, 'noTests')
    throw err
  }
}

/** What adding a suite would propose, for the dialog. */
export interface ExistingTestsPreview {
  testFiles: number
  /** Every test, counted as `testCount` counts them. */
  tests: number
  /** How many proposed tests each choice makes, the ones that can't be
   * proposed left out: one per test, or one per test file. */
  perBlock: number
  perFile: number
  /** How many of `tests` can't be proposed. */
  cantPropose: number
  /** Whether some tests may be missing, or missing checks: one can't be
   * proposed, or an import may have been read wrongly. */
  needsCheck: boolean
  envFilesLeftOut: string[]
}

/** How many tests a suite holds, counted as "Each test" makes proposed
 * tests: each known test, and a file whose tests can't be told apart as
 * one. The one count the preview, the dialog and the document's text use. */
export function testCount(suite: SuiteForProposals): number {
  return testsIn(suite.testFiles)
}

/** The tests some files hold, as `testCount` counts them. */
function testsIn(files: SuiteForProposals['testFiles']): number {
  return files.reduce((n, f) => n + (f.blocks.length || 1), 0)
}

function previewOf(suite: SuiteForProposals): ExistingTestsPreview {
  const tests = testCount(suite)
  const readable = suite.testFiles.filter(f => !f.unreadable)
  const perBlock = testsIn(readable)
  return {
    testFiles: suite.testFiles.length,
    tests,
    perBlock,
    perFile: readable.length,
    cantPropose: tests - perBlock,
    needsCheck: perBlock < tests || suite.importsUnsure === true,
    envFilesLeftOut: suite.envFilesLeftOut,
  }
}

/** Read a suite's zip and say what adding it would propose. Saves
 * nothing. Throws {@link ExistingTestsRefused}. */
export async function previewExistingTests(zip: Uint8Array): Promise<ExistingTestsPreview> {
  return previewOf(await readZip(zip))
}

/**
 * A suite's tests as a document's parts: one per `test()` block, or one
 * per test file. A file that can't be read is one part either way, with
 * its reason, since its tests can't be told apart. Each part names its
 * test (`sourceTest`), and its `sourceKey` (the file, and the block's
 * place in it) is what identifies it if the document is read again. Pure.
 */
export function existingTestParts(suite: SuiteForProposals, per: ProposePer): IReferenceDocPart[] {
  const parts: IReferenceDocPart[] = []
  const cut = (s: string) => s.slice(0, PART_TITLE_MAX)
  for (const file of suite.testFiles) {
    const reason = file.unreadable ? `It ${file.unreadable}`.slice(0, UNREAD_REASON_MAX) : undefined
    const unread = reason
      ? { unreadReason: reason, unreadBy: 'reader' as const, ...(file.missingImport ? { missingImport: cut(file.missingImport) } : {}) }
      : {}
    // One part for the file when each file is one proposed test, or when
    // its tests can't be told apart (it can't be parsed, or a helper it
    // imports sets them up). A file whose
    // tests are known keeps one part per test, each with the file's reason,
    // so every test is accounted for.
    if (per === 'file' || file.blocks.length === 0) {
      parts.push({
        id: randomUUID(),
        title: cut(file.path),
        origin: 'document',
        sourceKey: `file:${file.path}`,
        sourceTest: { file: file.path },
        ...unread,
      })
      continue
    }
    for (const block of file.blocks) {
      parts.push({
        id: randomUUID(),
        title: cut(block.title || file.path),
        origin: 'document',
        sourceKey: `test:${file.path}#${block.index}`,
        sourceTest: { file: file.path, block: block.index, ...(block.title ? { title: block.title } : {}) },
        ...unread,
      })
    }
  }
  return parts
}

/** The document's text: the list of tests found, which is what a person
 * reading the document sees, and what ties its parts to it. Pure. */
export function existingTestsText(fileName: string, suite: SuiteForProposals, per: ProposePer): string {
  const tests = testCount(suite)
  const lines = [
    `Existing Playwright tests from ${fileName}: ${tests} tests in ${suite.testFiles.length} files, one proposed test for each ${per === 'block' ? 'test' : 'test file'}.`,
  ]
  for (const file of suite.testFiles) {
    lines.push('', file.path)
    if (file.unreadable) lines.push(`  It ${file.unreadable}`)
    else if (file.blocks.length === 0) lines.push("  Its tests are set up by a helper it uses, so they're read as one.")
    for (const block of file.blocks) lines.push(`  - ${block.title}${block.inLoop ? ' (repeats for each item)' : ''}`)
  }
  return lines.join('\n') + '\n'
}

/**
 * Add a suite's existing tests to an application as a reference document,
 * save its files, and queue its read. The files are saved first, under the
 * new document's id, and removed again if the document can't be saved.
 * Throws {@link ExistingTestsRefused}.
 */
export async function addExistingTests(input: {
  workspaceId: string
  applicationId: string
  userId: string
  zip: Uint8Array
  fileName: string
  proposePer: ProposePer
}): Promise<{ doc: IReferenceDoc }> {
  const suite = await readZip(input.zip)
  const text = existingTestsText(input.fileName, suite, input.proposePer)
  const contentHash = createHash('sha256').update(text, 'utf8').digest('hex')
  const doc: IReferenceDoc = {
    id: randomUUID(),
    filename: input.fileName,
    text,
    mimeType: 'application/zip',
    sizeBytes: Buffer.byteLength(text, 'utf8'),
    originalSizeBytes: input.zip.byteLength,
    contentHash,
    extractorVersion: EXISTING_TESTS_READER,
    uploadedAt: new Date(),
    uploadedBy: input.userId,
    source: 'user',
    origin: 'upload',
    contents: 'existing-tests',
    proposePer: input.proposePer,
    // Each round resolves the saved files' imports again, so it needs the
    // folder they came in too.
    ...(suite.topFolder !== null ? { topFolder: suite.topFolder } : {}),
    ...(suite.importsUnsure ? { importsUnsure: true } : {}),
    // The parts are the tests, tied to this text, so a read uses them as
    // they are and never looks for parts of its own.
    parts: existingTestParts(suite, input.proposePer),
    partsContentHash: contentHash,
  }

  // One cleanup path for the files and the document: a failure in either,
  // a partly written set of files included, removes every file saved
  // under this document's id.
  let result: Awaited<ReturnType<typeof applicationRepo.pushReferenceDoc>>
  try {
    await saveReferenceDocFiles({
      workspaceId: input.workspaceId,
      applicationId: input.applicationId,
      referenceDocId: doc.id,
      files: suite.files,
    })
    result = await applicationRepo.pushReferenceDoc(
      input.applicationId,
      input.workspaceId,
      doc,
      REFERENCE_DOC_TEXT_TOTAL_CAP,
      REFERENCE_DOC_ORIGINAL_SIZE_TOTAL_CAP,
    )
  } catch (err) {
    await deleteReferenceDocFiles(doc.id).catch(() => undefined)
    throw err
  }
  if (result.kind !== 'ok') {
    await deleteReferenceDocFiles(doc.id).catch(() => undefined)
    if (result.kind === 'not-found') throw new ExistingTestsRefused('Application not found.', 'notFound')
    throw new ExistingTestsRefused(
      "This app's documents already hold as much text as OttoTester reads for one app. Remove a document to make room, then add the tests again.",
      'textCap',
    )
  }

  void enqueueProposerForReferenceDoc({
    workspaceId: input.workspaceId,
    applicationId: input.applicationId,
    referenceDocId: doc.id,
    triggeredByUserId: input.userId,
  })
  return { doc }
}

/** The reason of a test that wasn't proposed and whose code didn't all fit.
 * In our words and not the model's: what it says it lacked is code we left
 * out, and "isn't provided" reads as missing from the zip. */
export const CODE_TOO_LONG_REASON = 'Its code is too long for the AI model to read all of it.'

/** The Playwright config's text as a round gives it, or '' when the zip has
 * none. It says what a test file doesn't, such as a session every test
 * starts with. Outside the code, so it never pushes out a test's own file:
 * `roundFrameLength` counts it. */
export function roundConfigText(files: ReadonlyArray<{ path: string; content: string; encoding: string }>): string {
  const path = findConfigs(files.map(f => f.path))[0]
  const config = files.find(f => f.path === path && f.encoding === 'utf8')
  return config ? `\n## The Playwright config\n\n### ${config.path}\n\`\`\`\n${config.content}\n\`\`\`\n` : ''
}

/** What a round asks of a part that may be split. In the round's own text and
 * not only the system prompt, which a person may publish a body of their
 * own for, because the answer is checked by it. */
const MAY_BE_TWO = 'A part marked "may be two" holds tests that may run both signed in and signed out. When they do, a loop over login states included, give it two candidates: one with `signsIn` "yes" and one with "no", each with the checks of the tests that run that way, every check of a test in a loop in both, and a name that says which, such as "Opens the filter drawer (signed in)". When they run one way only, give it one candidate.'

/** What a round asks of a half of a split part: the test as it runs in that
 * state. */
const halfOf = (signedIn: boolean): string =>
  ` Only as it runs signed ${signedIn ? 'in' : 'out'}: give it one candidate, with \`signsIn\` "${signedIn ? 'yes' : 'no'}", and the checks of its tests that run signed ${signedIn ? 'in' : 'out'}.`

/** What a round's text says before its code: its tests, each half of a split
 * test in its state and each part that may be split marked, and the config. */
function roundHead(
  parts: ReadonlyArray<{ index: number; part: Pick<IReferenceDocPart, 'sourceTest'> }>,
  configText: string | undefined,
  mayBeTwo: ReadonlySet<number> = new Set(),
): string[] {
  const lines: string[] = ['## The tests to write', '']
  // A half is never split again.
  const marked = (index: number, t: NonNullable<IReferenceDocPart['sourceTest']>) => t.signedIn === undefined && mayBeTwo.has(index)
  for (const { index, part } of parts) {
    const t = part.sourceTest
    if (!t) continue
    const state = t.signedIn !== undefined ? halfOf(t.signedIn) : marked(index, t) ? ' (may be two)' : ''
    lines.push(t.block === undefined
      ? `Part ${index}: the whole file ${t.file}.${state}`
      : `Part ${index}: in ${t.file}, test number ${t.block + 1}${t.title ? `, "${t.title}"` : ''}.${state}`)
  }
  if (parts.some(p => p.part.sourceTest && marked(p.index, p.part.sourceTest))) lines.push('', MAY_BE_TWO)
  if (configText) lines.push(configText.trimEnd())
  lines.push('', '## The code')
  return lines
}

/** How long a round's text can be apart from its code, so the caller can take
 * it off the limit: what comes before the code, and the line each file starts
 * on. For all the tests asked for, so no round of theirs is over it. */
export function roundFrameLength(
  parts: ReadonlyArray<{ index: number; part: Pick<IReferenceDocPart, 'sourceTest'> }>,
  configText: string,
  fileCount: number,
  mayBeTwo?: ReadonlySet<number>,
): number {
  return roundHead(parts, configText, mayBeTwo).join('\n').length + fileCount + 1
}

/** The checks one test of a round can keep, by the numbers the code gives
 * them. */
export interface PartChecks {
  /** The ones in the test's own code. */
  own: ReadonlyMap<number, CodeCheck>
  /** The ones in all the code it was read with, but for its file's other
   * tests. */
  known: ReadonlyMap<number, CodeCheck>
  /** Of `own`, the numbers of those in a test written inside a loop, which
   * runs in each state a loop over login states gives it. Absent: none. */
  looped?: ReadonlySet<number>
}

/**
 * The code of a suite's files with every check in it numbered, and those
 * checks by their numbers. A proposed test's results point at them, so what
 * a result checks is never a matter of wording. Numbered over the whole
 * suite, so a check keeps its number whatever is read beside it. Pure.
 */
function numberChecks(files: ReadonlyArray<{ path: string; content: string; encoding: string }>): {
  text: ReadonlyMap<string, string>
  checks: ReadonlyMap<string, ReadonlyMap<number, CodeCheck>>
} {
  const text = new Map<string, string>()
  const checks = new Map<string, Map<number, CodeCheck>>()
  let next = 1
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    if (f.encoding !== 'utf8') continue
    const found = isCodeFile(f.path) ? checksIn(f.content, f.path) : []
    const numbered = new Map(found.map(c => [next++, c] as const))
    checks.set(f.path, numbered)
    text.set(f.path, [...numbered].reverse().reduce((out, [n, c]) => `${out.slice(0, c.start)}/* check ${n} */ ${out.slice(c.start)}`, f.content))
  }
  return { text, checks }
}

/** What one round gives the proposer. */
export interface RoundSource {
  /** How many of the tests asked for the round holds, from the first. */
  count: number
  /** What the model is given. Null when the round's test file itself doesn't
   * fit: a test written from none of its code is made up, so it isn't sent. */
  text: string | null
  /** The numbers of the round's tests some code was left out for. */
  codeLeftOut: number[]
  /** The checks each of its tests can keep, by the test's number. */
  checks: ReadonlyMap<number, PartChecks>
}

/**
 * What one round of a document of existing tests gives the proposer: the
 * round's tests, numbered as the read numbers its parts, then the code
 * they need, each file once: the test files, every file they reach
 * through their imports, and the `.feature` files holding the scenarios
 * they name. Pure: reads only the saved files given.
 *
 * **The one owner of how much a round holds.** Of the tests asked for, it
 * takes as many as fit in `maxChars` with all their code. A test over it is
 * read with the files nearest it, only beside tests of its own file, which
 * need the same code, and is in `codeLeftOut`. So what a test gets never
 * depends on the tests read with it. A file left out is named, and its name
 * counts too, so the text is never over the limit.
 */
export function existingTestsRoundSource(
  files: ReadonlyArray<{ path: string; content: string; encoding: string }>,
  parts: ReadonlyArray<{ index: number; part: Pick<IReferenceDocPart, 'title' | 'sourceTest'> }>,
  opts: { maxChars: number; topFolder?: string; configText?: string; mayBeTwo?: ReadonlySet<number> },
): RoundSource {
  const folder = suiteFolder(files.map(f => ({ path: f.path, content: f.encoding === 'utf8' ? f.content : null })))
  const reader = openSuite(folder, opts.topFolder)
  const numbered = numberChecks(files)
  // Each file as the round gives it, its name and its checks' numbers
  // included, so what is sent is what is counted.
  const code = new Map([...numbered.text].map(([path, text]) => [path, `\n### ${path}\n\`\`\`\n${text}\n\`\`\``] as const))
  const testFilesOf = (some: typeof parts) => [...new Set(some.map(p => p.part.sourceTest?.file).filter((f): f is string => !!f))]
  const featuresOf = new Map(testFilesOf(parts).map((file) => {
    const { scenarios } = reader.readTest(file)
    return [file, scenarios.length > 0
      ? files.filter(f => f.path.endsWith('.feature') && scenarios.some(s => f.content.includes(s))).map(f => f.path)
      : []] as const
  }))
  /** The files chosen for some tests, the nearest to them first. */
  const chosenFor = (some: typeof parts) => {
    const tests = testFilesOf(some)
    return [...new Set([...reader.reach(tests).files, ...tests.flatMap(f => featuresOf.get(f)!)])].filter(p => code.has(p))
  }
  const fits = (some: typeof parts) => chosenFor(some).reduce((n, p) => n + code.get(p)!.length, 0) <= opts.maxChars

  let count = Math.min(1, parts.length)
  for (; count < parts.length; count++) {
    const more = parts.slice(0, count + 1)
    const sameFile = testFilesOf(more).length === testFilesOf(more.slice(0, -1)).length
    if (!sameFile && !fits(more)) break
  }
  const round = parts.slice(0, count)
  const chosen = chosenFor(round)
  const leftOutNote = (p: string) => `\n### ${p}\n(Left out: the code for this round is too long.)`
  // Room kept for each file not yet placed: for its name, or for the file
  // itself when that is shorter.
  const least = (p: string) => Math.min(leftOutNote(p).length, code.get(p)!.length)
  let kept = chosen.reduce((n, p) => n + least(p), 0)
  if (testFilesOf(round).some(f => code.has(f) && kept - least(f) + code.get(f)!.length > opts.maxChars)) {
    return { count, text: null, codeLeftOut: round.map(p => p.index), checks: new Map() }
  }

  const lines = roundHead(round, opts.configText, opts.mayBeTwo)
  let used = 0
  let leftOut = false
  const sent = new Set<string>()
  for (const p of chosen) {
    const text = code.get(p)!
    kept -= least(p)
    const fitsStill = used + text.length + kept <= opts.maxChars
    const entry = fitsStill ? text : leftOutNote(p)
    if (fitsStill) sent.add(p)
    else leftOut = true
    used += entry.length
    lines.push(entry)
  }
  const checks = new Map(round.map(({ index, part }): [number, PartChecks] => {
    const file = part.sourceTest?.file
    const inFile = [...(file !== undefined && sent.has(file) ? numbered.checks.get(file) ?? [] : [])]
    const ranges = file !== undefined ? reader.testRanges(file) : []
    const block = part.sourceTest?.block
    const mine = block === undefined ? ranges : ranges.slice(block, block + 1)
    const others = ranges.filter(r => !mine.includes(r))
    const within = (c: CodeCheck, some: typeof ranges) => some.some(r => c.start >= r.start && c.end <= r.end)
    // The tests written inside a loop, in the order `testRanges` has them.
    const sf = file !== undefined ? reader.graph.sourceOf(file) : null
    const inLoop = sf ? testBlocksIn(sf, specifier => reader.importsTeamFile(file!, specifier)).map(b => b.inLoop) : []
    const looping = mine.filter(r => inLoop[ranges.indexOf(r)])
    const own = inFile.filter(([, c]) => within(c, mine))
    const looped = new Set(own.filter(([, c]) => within(c, looping)).map(([n]) => n))
    return [index, {
      own: new Map(own),
      known: new Map(chosenFor([{ index, part }]).filter(p => sent.has(p))
        .flatMap(p => [...numbered.checks.get(p)!].filter(([, c]) => p !== file || !within(c, others)))),
      ...(looped.size > 0 ? { looped } : {}),
    }]
  }))
  // A round over the limit holds tests of one file, so what was left out is
  // all of theirs.
  return { count, text: lines.join('\n') + '\n', codeLeftOut: leftOut ? round.map(p => p.index) : [], checks }
}

/**
 * Of the files the model says it lacked for a test, the first the document
 * doesn't hold, or null when it holds them all. The model names them as it
 * likes, so a name matches a saved file with or without its extension, its
 * first folders, or a leading `./`. Pure.
 */
export function firstNotSaved(needs: readonly string[], savedPaths: readonly string[]): string | null {
  const bare = (p: string) => p.replace(/^(?:\.{0,2}\/)+/, '').replace(/\.[cm]?[jt]sx?$/, '').replace(/\/index$/, '')
  const saved = savedPaths.map(bare)
  for (const need of needs) {
    const n = bare(need.trim())
    if (!n) continue
    if (!saved.some(s => s === n || s.endsWith(`/${n}`) || n.endsWith(`/${s}`))) return need.trim()
  }
  return null
}
