/**
 * Tools for an app's references: the documents and links OttoTester reads
 * to learn what the app should do, and proposes tests from.
 *
 * Adding a reference starts that reading at once, so both adding tools
 * spend AI credits and say so. The reading runs in the background;
 * `list_references` shows how far it has got.
 *
 * The app's API reply carries each reference's full text, and the rest of
 * the app with it. The reply here keeps each reference's name, kind and
 * reading state, never the text. Pasted text is sent as a text file,
 * because the upload route takes a file and nothing else.
 *
 * Deleting and editing call the same routes the web app's references tab
 * does, so a delete handles the reference's proposed tests the way the
 * screen's does, and an edit marks an already-read reference out of date
 * the same way. Neither has OttoTester read the reference again, so
 * neither spends AI credits. (The edit fetches the app afterwards only to
 * build its reply.)
 *
 * Reviewing what a read found follows the screen's review step
 * (`DocumentPartsReview.tsx`): the same review states, the same items, and
 * the same confirm route, which archives every active proposed test of the
 * cleared items. One rule is the tools' own: confirming must name every
 * current item exactly once, kept or cleared, because the route clears
 * whatever is not kept.
 *
 * A zip of existing tests is a reference too, but its items are its tests.
 * They have no quoted passage, before a read or after one, so by the
 * review's rules it would say "read again" forever. Like the screen, the
 * tools show no review for it, and no test kinds, which its read ignores.
 */
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { ToolContext } from './index.js'
import { appId, appPath, TEST_KINDS, workspaceId } from './inputs.js'
import { answer, capped, cleanOptional, cleanText, compact, list, MAX_NAME, num, obj, refusal, reply, str, when } from './output.js'

/** The most text one pasted reference may hold, in characters. The app's
 * references share a size limit the API enforces; this only stops an
 * agent from sending a whole book in one call. */
const MAX_PASTED = 400_000
/** The most references one reply lists. */
const MAX_LISTED = 500
/** Found items per page of `list_reference_items`. Paged rather than cut,
 * because confirming must name every item: one an agent never saw must
 * not be cleared. */
const ITEMS_PER_PAGE = 50

const referenceId = z.string().min(1).describe('The reference id, from list_references.')

/** What a reference counts as, as the API names it. */
const REFERENCE_TYPES = ['requirements', 'defects', 'reference'] as const

/** The test kinds a reference has chosen, or `default` when it has none
 * of its own. The default itself is the server's to decide, so it is not
 * repeated here as a list. A stored empty list means the default too,
 * as it does to the server. */
function testKindsOf(raw: unknown): string[] | 'default' {
  const kinds = list(raw).filter((k): k is string => (TEST_KINDS as readonly unknown[]).includes(k))
  return kinds.length > 0 ? kinds : 'default'
}

/** Who set a reference's type, from the API's `kindSource`: a person, the
 * type OttoTester suggested when it finished reading, or nobody yet, in
 * which case the type is the `reference` fallback. Without this an agent
 * shows the fallback as if someone had chosen it. */
function typeSetByOf(source: unknown): 'person' | 'suggestion' | 'nobody' | undefined {
  switch (source) {
    case 'user':
      return 'person'
    case 'suggested':
      return 'suggestion'
    case 'none':
      return 'nobody'
    default:
      return undefined
  }
}

/** The read states in which a read is still going: waiting its turn,
 * running, or waiting to try again. A done or failed read keeps its saved
 * progress (a failed one can carry on from it), so the state decides, not
 * the progress being there. */
const STILL_READING: ReadonlySet<unknown> = new Set(['pending', 'extracting', 'retrying'])

/** Whether a reference is a zip of a team's existing tests: the API's own
 * mark, the one the screen's review goes by. */
function isExistingTests(doc: Record<string, unknown>): boolean {
  return doc.contents === 'existing-tests'
}

/** Which half of a test split for running signed in and signed out an item
 * of a zip is, or undefined for one that wasn't split. */
function runsOf(signedIn: unknown): 'signed in' | 'signed out' | undefined {
  return signedIn === true ? 'signed in' : signedIn === false ? 'signed out' : undefined
}

/** How far a read still going has got. A long reference is read a few
 * parts at a time, so a read can run for minutes; without this it looks
 * stuck. Undefined when the read is not going, or has saved no progress
 * (a read that has not started its rounds). The screen calls the parts
 * requirements or defects; that rule is the frontend's, so this says
 * parts. */
function readProgressOf(doc: Record<string, unknown>): string | undefined {
  if (!STILL_READING.has(doc.extractionStatus)) return undefined
  const progress = obj(doc.readProgress)
  if (!Array.isArray(progress.partIds)) return undefined
  const total = progress.partIds.length
  if (total === 0) return 'finding the parts to read'
  const done = Math.min(Math.max(num(progress.partsDone) ?? 0, 0), total)
  return `${done} of ${total} parts read`
}

/** The items a read found that are still in the reference. An item the
 * text no longer holds stays saved but is not reviewed, as on the screen. */
function itemsInReference(doc: Record<string, unknown>): Record<string, unknown>[] {
  return list(doc.parts).map(obj).filter(p => !p.missingFromSourceAt)
}

/** Why a found list can't be confirmed as it stands, or undefined when it
 * can: it was found from older text, or something in it has no quote.
 * Reading the reference again fixes both. The screen's rule, from
 * `DocumentPartsReview.tsx`. */
function readAgainReason(doc: Record<string, unknown>): string | undefined {
  if (doc.partsContentHash !== doc.contentHash) return 'The reference changed after this list was found. Read it again, then review.'
  if (itemsInReference(doc).some(p => !p.quote)) return 'Some items have no quoted passage. Read the reference again, then review.'
  return undefined
}

/** Where a person's review of what a read found stands, by the screen's
 * row rules: nothing to review in a zip of existing tests, while a read is
 * going, or when no found item is still in the reference. Otherwise, in
 * this order: "read again" when the list can't be confirmed as it stands,
 * "confirmed" while the confirmed list matches the text, else "waiting". A
 * failed read can leave items to review too, as the row allows. */
function reviewOf(doc: Record<string, unknown>): { review?: 'waiting' | 'confirmed' | 'read again'; reviewedAt?: string } {
  if (isExistingTests(doc) || STILL_READING.has(doc.extractionStatus) || itemsInReference(doc).length === 0) return {}
  if (readAgainReason(doc)) return { review: 'read again' }
  if (doc.partsConfirmedAt) return { review: 'confirmed', reviewedAt: when(doc.partsConfirmedAt) }
  return { review: 'waiting' }
}

/** One reference as it goes out: never its text. */
function reference(raw: unknown, secrets: readonly string[]) {
  const doc = obj(raw)
  const link = doc.origin === 'link'
  const existingTests = isExistingTests(doc)
  return compact({
    id: str(doc.id),
    name: cleanText(doc.filename, secrets, MAX_NAME),
    contents: existingTests ? 'existing-tests' : undefined,
    type: str(doc.effectiveKind),
    typeSetBy: typeSetByOf(doc.kindSource),
    testKinds: existingTests ? undefined : testKindsOf(doc.proposerIntents),
    // How many suggestions the last read left out because their kind is
    // not among testKinds: why a read can produce few or no tests. Zero
    // stays: it means the kinds were applied and left nothing out, which
    // differs from a read with no kinds applied (no count at all).
    leftOutByTestKinds: num(doc.skippedByKindCount),
    ...reviewOf(doc),
    from: link ? 'link' : 'file',
    link: link ? cleanOptional(doc.sourceUrl, secrets) : undefined,
    reading: str(doc.extractionStatus),
    readProgress: readProgressOf(doc),
    retryAt: doc.extractionStatus === 'retrying' ? when(doc.extractionRetryAt) : undefined,
    readingProblem: cleanOptional(doc.extractionFailureReason, secrets),
    proposedTests: num(doc.candidateCount),
    // Only a change of test kinds could mark a zip, and the API refuses
    // one now. A zip marked before that is as up to date as any.
    proposedTestsMayBeOutOfDate: doc.suggestionsStale === true && !existingTests ? true : undefined,
    sizeBytes: num(doc.sizeBytes),
    addedAt: when(doc.uploadedAt),
    readAt: when(doc.extractedAt),
  })
}

/** One reference's API path. */
const referencePath = (workspace: string, app: string, reference: string) =>
  `${appPath(workspace, app)}/reference-docs/${encodeURIComponent(reference)}`

/** A file name ending in `.md` or `.txt`, which the upload reads as text. */
function textFileName(name: string): string {
  const trimmed = name.trim().replace(/[\\/]/g, '-')
  return /\.(md|txt)$/i.test(trimmed) ? trimmed : `${trimmed}.md`
}

export function registerReferenceTools(server: McpServer, ctx: ToolContext): void {
  const { api, secrets } = ctx

  server.registerTool(
    'list_references',
    {
      title: 'List references',
      description:
        "Lists an app's references: the documents and links OttoTester reads to learn what the app should do. Each " +
        'shows its type (requirements, defects or reference) and typeSetBy: "person" when someone chose it, ' +
        '"suggestion" when OttoTester suggested it on finishing a read, or "nobody" when neither has happened yet and ' +
        'it counts as reference. A person\'s choice wins over a suggestion. Each also shows the kinds of tests it ' +
        'suggests ("default" means all three: positive, negative and edge-case), whether reading it is waiting, ' +
        'running, retrying, done or failed, and how many proposed tests came from it. A long reference is read a few ' +
        'parts at a time and can take several minutes: readProgress shows how far a read has got, and retryAt when ' +
        'a failed try runs again. leftOutByTestKinds says how many suggestions the last read left out because their ' +
        'kind is not in testKinds, which explains a read with few or no tests. review shows where a person\'s review ' +
        'of what a read found stands: "waiting" for someone to review it (list_reference_items, then ' +
        'confirm_reference_items), "confirmed" with reviewedAt, or "read again" when the list must be found again ' +
        'before it can be confirmed. contents is "existing-tests" for a zip of a team\'s own Playwright tests: a ' +
        'reference of existing tests has no test kinds, and nothing to review.',
      inputSchema: { workspaceId, appId },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    args =>
      answer(api.get(appPath(args.workspaceId, args.appId)), secrets, raw => {
        const { shown, notShown } = capped(list(obj(raw).referenceDocs), MAX_LISTED)
        return compact({ references: shown.map(doc => reference(doc, secrets)), referencesNotShown: notShown })
      }),
  )

  server.registerTool(
    'add_reference',
    {
      title: 'Add a reference',
      description:
        'Adds a reference to an app from text: a requirement, a user story, a spec, or the content of a Markdown or ' +
        'text file. OttoTester starts reading it at once and proposes tests from it, which spends AI credits. Its ' +
        'type starts as reference, set by nobody; OttoTester suggests a type when it finishes reading, and a ' +
        "person's choice through edit_reference wins over it. A long reference is read a few parts at a time and " +
        'can take several minutes. Check progress with list_references.',
      inputSchema: {
        workspaceId,
        appId,
        name: z.string().min(1).max(MAX_NAME).describe('What to call it, such as "Password reset story". Saved as a Markdown file.'),
        content: z.string().min(1).max(MAX_PASTED).describe('The text, in Markdown or plain text.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    args => {
      const filename = textFileName(args.name)
      return answer(
        api.upload(`${appPath(args.workspaceId, args.appId)}/reference-docs`, {
          field: 'file',
          filename,
          content: args.content,
          type: filename.toLowerCase().endsWith('.txt') ? 'text/plain' : 'text/markdown',
        }),
        secrets,
        raw => reference(raw, secrets),
      )
    },
  )

  server.registerTool(
    'add_reference_link',
    {
      title: 'Add a reference link',
      description:
        "Adds a web page as a reference to an app, such as a public spec or help page. OttoTester reads it at once and " +
        'proposes tests from it, which spends AI credits. A link the app already has is refused; refresh_reference reads it again.',
      inputSchema: {
        workspaceId,
        appId,
        url: z.string().min(1).max(2_000).describe('The page, starting with http:// or https://.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    args => {
      try {
        const protocol = new URL(args.url).protocol
        if (protocol !== 'http:' && protocol !== 'https:') throw new Error('not web')
      } catch {
        return refusal('The link must be a full web address, starting with http:// or https://.', secrets)
      }
      return answer(api.post(`${appPath(args.workspaceId, args.appId)}/reference-docs/link`, { url: args.url }), secrets, raw =>
        reference(raw, secrets),
      )
    },
  )

  server.registerTool(
    'refresh_reference',
    {
      title: 'Read a link again',
      description:
        'Reads a link reference again, for when the page has changed. It does not propose tests again; when the ' +
        'proposed tests may be out of date the reply says so, and propose_tests redoes them.',
      inputSchema: { workspaceId, appId, referenceId },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async args => {
      const res = await api.post(`${referencePath(args.workspaceId, args.appId, args.referenceId)}/refresh`, {})
      if (!res.ok) return refusal(res.message, secrets)
      return reply(compact({ refreshed: true, proposedTestsMayBeOutOfDate: obj(res.data).suggestionsStale === true ? true : undefined }))
    },
  )

  server.registerTool(
    'edit_reference',
    {
      title: 'Edit a reference',
      description:
        'Changes what a reference counts as, which kinds of tests it suggests, or both. A setting left out stays as it ' +
        'is. Changing the kinds of a reference already read marks it out of date in list_references; propose_tests then ' +
        'suggests only the chosen kinds. A reference of existing tests has no test kinds, so changing them is refused. ' +
        'Editing does not read the reference again and spends no AI credits.',
      inputSchema: {
        workspaceId,
        appId,
        referenceId,
        type: z
          .enum(REFERENCE_TYPES)
          .optional()
          .describe('What the reference is: requirements the app must meet, defects it has had, or other reference material.'),
        testKinds: z
          .array(z.enum(TEST_KINDS))
          .min(1)
          .nullable()
          .optional()
          .describe(
            'The kinds of tests it suggests: happy-path (the usual path), negative (bad input or a refusal) and ' +
              'edge-case (limits and unusual cases). null goes back to the default, which suggests all three.',
          ),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async args => {
      if (args.type === undefined && args.testKinds === undefined) {
        return refusal('Send type, testKinds, or both.', secrets)
      }
      // `compact` drops a setting left out but keeps `null`, which is how
      // the API is told to go back to the default kinds.
      const res = await api.patch(
        referencePath(args.workspaceId, args.appId, args.referenceId),
        compact({ kind: args.type, proposerIntents: args.testKinds }),
      )
      if (!res.ok) return refusal(res.message, secrets)
      // The edit's own reply has no resolved type or proposed-test count, so
      // the reference is read back the way list_references reads it. The
      // edit is saved either way; a failed read-back only shortens the reply.
      const after = await api.get(appPath(args.workspaceId, args.appId))
      const doc = after.ok ? list(obj(after.data).referenceDocs).find(d => str(obj(d).id) === args.referenceId) : undefined
      return reply(doc ? reference(doc, secrets) : { edited: true, referenceId: args.referenceId })
    },
  )

  server.registerTool(
    'list_reference_items',
    {
      title: "List what a read found",
      description:
        'Lists what OttoTester found when it read a reference: the requirements, defects or topics, each with its id, ' +
        'title, the passage it was found in, and whether it is kept. Only items still in the reference are listed, as ' +
        'on the screen. listVersion is the version of this list; confirm_reference_items needs it, so a review never ' +
        `confirms a list nobody saw. ${ITEMS_PER_PAGE} items a page: read every page before confirming. A reference of ` +
        'existing tests lists its tests, with nothing to review; a test that runs signed in and signed out is two, and ' +
        'each says which in runs.',
      inputSchema: {
        workspaceId,
        appId,
        referenceId,
        page: z.number().int().min(1).optional().describe('Which page, starting at 1.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async args => {
      const res = await api.get(appPath(args.workspaceId, args.appId))
      if (!res.ok) return refusal(res.message, secrets)
      const doc = list(obj(res.data).referenceDocs).map(obj).find(d => str(d.id) === args.referenceId)
      if (!doc) return refusal('That reference is not in this app. list_references lists the ones it has.', secrets)
      const items = itemsInReference(doc)
      const pages = Math.max(1, Math.ceil(items.length / ITEMS_PER_PAGE))
      const page = Math.min(args.page ?? 1, pages)
      const shown = items.slice((page - 1) * ITEMS_PER_PAGE, page * ITEMS_PER_PAGE)
      const { review } = reviewOf(doc)
      const existingTests = isExistingTests(doc)
      return reply(compact({
        referenceId: args.referenceId,
        review,
        readAgain: review === 'read again' ? readAgainReason(doc) : undefined,
        listVersion: existingTests ? undefined : str(doc.partsContentHash),
        total: items.length,
        page,
        pages,
        items: shown.map(p => compact({
          id: str(p.id),
          title: cleanText(p.title, secrets, MAX_NAME),
          quote: cleanOptional(p.quote, secrets),
          // As on the screen, an item with no quote shows as not kept: it
          // can't be kept until the reference is read again. A zip's
          // tests are not kept or cleared.
          kept: existingTests ? undefined : p.excluded !== true && Boolean(p.quote),
          // A test that runs signed in and signed out was split into two
          // items, one for each.
          runs: existingTests ? runsOf(obj(p.sourceTest).signedIn) : undefined,
        })),
      }))
    },
  )

  server.registerTool(
    'confirm_reference_items',
    {
      title: 'Confirm what a read found',
      description:
        'Confirms a person\'s review of what a read found, as the screen\'s Confirm does. Name every current item ' +
        'exactly once, in either keep or clear: an item left out, named twice, or not in the list is refused, so ' +
        'nothing is cleared unseen. Kept items of a requirements or defects reference count toward coverage. Cleared ' +
        'items no longer count, and all their active proposed tests are archived, edited ones and ones tests were made ' +
        'from included, so check with the person first. Archived ones can be brought back with edit_proposed_test. ' +
        'type, when sent, sets what the reference is in the same step. Refused while the reference is being read, ' +
        'when the list changed since listVersion, when the list must be read again, or for a reference of existing ' +
        'tests, which has nothing to confirm.',
      inputSchema: {
        workspaceId,
        appId,
        referenceId,
        listVersion: z.string().min(1).describe('The listVersion from list_reference_items.'),
        keep: z.array(z.string().min(1)).describe('The ids of the items to keep, from list_reference_items.'),
        clear: z.array(z.string().min(1)).describe('The ids of the items to clear. Together with keep, every current item.'),
        type: z
          .enum(REFERENCE_TYPES)
          .optional()
          .describe('What the reference is: requirements the app must meet, defects it has had, or other reference material.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async args => {
      const app = await api.get(appPath(args.workspaceId, args.appId))
      if (!app.ok) return refusal(app.message, secrets)
      const doc = list(obj(app.data).referenceDocs).map(obj).find(d => str(d.id) === args.referenceId)
      if (!doc) return refusal('That reference is not in this app. list_references lists the ones it has.', secrets)
      // Refused here, as the screen offers none: the API would clear every
      // test of the zip, since none has a quote, and archive their proposed
      // tests.
      if (isExistingTests(doc)) {
        return refusal(
          'This reference holds existing tests, so there is nothing to confirm. list_proposed_tests shows the tests proposed from them.',
          secrets,
        )
      }
      // Both checks below run before every send, even while the status says
      // a read is going. The API decides that from the read's job, not the
      // status, so a status left behind by a read that stopped does not stop
      // the confirm.
      //
      // The screen's read-again rule: the API clears an item with no quote
      // even when it is in keep, and archives its proposed tests.
      const reason = readAgainReason(doc)
      if (reason && itemsInReference(doc).length > 0) return refusal(reason, secrets)
      // Every current item must be named once. The route clears whatever is
      // not kept, so an item the agent never saw would be cleared.
      const current = new Set(itemsInReference(doc).map(p => str(p.id)).filter((id): id is string => !!id))
      const named = [...args.keep, ...args.clear]
      const both = args.keep.filter(id => args.clear.includes(id))
      if (both.length > 0) return refusal(`An item can't be both kept and cleared: ${both.slice(0, 10).join(', ')}.`, secrets)
      const twice = [...new Set(named.filter((id, i) => named.indexOf(id) !== i))]
      if (twice.length > 0) return refusal(`Name each item once. Named more than once: ${twice.slice(0, 10).join(', ')}.`, secrets)
      const unknown = named.filter(id => !current.has(id))
      if (unknown.length > 0) {
        return refusal(`These ids are not in the current list: ${unknown.slice(0, 10).join(', ')}. list_reference_items shows it.`, secrets)
      }
      const missing = [...current].filter(id => !named.includes(id))
      if (missing.length > 0) {
        return refusal(
          `Name every item in keep or clear. ${missing.length} ${missing.length === 1 ? 'is' : 'are'} in neither: ` +
            `${missing.slice(0, 10).join(', ')}${missing.length > 10 ? ', …' : ''}.`,
          secrets,
        )
      }
      const res = await api.post(
        `${referencePath(args.workspaceId, args.appId, args.referenceId)}/confirm-parts`,
        compact({ keptPartIds: args.keep, partsContentHash: args.listVersion, kind: args.type }),
      )
      if (!res.ok) return refusal(res.message, secrets)
      const done = obj(res.data)
      return reply(compact({
        confirmed: true,
        referenceId: args.referenceId,
        type: args.type,
        kept: num(done.kept),
        cleared: num(done.excluded),
        proposedTestsArchived: num(done.archived),
      }))
    },
  )

  server.registerTool(
    'delete_reference',
    {
      title: 'Delete a reference',
      description:
        'Deletes a reference for good. It cannot be undone, so confirm with the person first. The proposed tests from ' +
        'it that nobody edited or used go with it. Edited ones, and ones tests were made from, stay, marked ' +
        'sourceDeleted in list_proposed_tests.',
      inputSchema: { workspaceId, appId, referenceId },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async args => {
      const res = await api.delete(referencePath(args.workspaceId, args.appId, args.referenceId))
      if (!res.ok) return refusal(res.message, secrets)
      return reply({ deleted: true, referenceId: args.referenceId })
    },
  )
}
