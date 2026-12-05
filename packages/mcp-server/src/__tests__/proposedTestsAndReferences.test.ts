/**
 * The proposed-test and reference tools, against a fake API: the shapes
 * they send, and that replies leave out what an agent can't use (a
 * proposed test's search vector, a reference's full text).
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { fakeApi } from './fakeApi.js'

const { routes, sent, call, connect, reset } = fakeApi()
beforeEach(reset)

const APP = '/api/workspaces/w1/applications/a1'

describe('proposed tests', () => {
  it('lists them without their search vector', async () => {
    routes[`GET ${APP}/candidates`] = () => ({
      body: [{
        _id: 'pt-1', name: 'Reset a password', description: 'A user resets a forgotten password.', intent: 'happy-path',
        tags: ['authentication'], active: true, source: 'proposed', referenceDocId: 'doc-1', vector: [0.1, 0.2, 0.3],
        contentHash: 'h', steps: [{ perform: 'Click Forgot password', expect: [{ kind: 'freeform', description: 'An email is sent' }] }],
      }],
    })
    const { data, text } = await call('list_proposed_tests', { workspaceId: 'w1', appId: 'a1', includeArchived: true, withSteps: true })
    expect(data.proposedTests).toEqual([{
      id: 'pt-1', name: 'Reset a password', description: 'A user resets a forgotten password.', intent: 'happy-path',
      tags: ['authentication'], addedBy: 'OttoTester', fromReference: 'doc-1', preconditions: [],
      steps: [{ perform: 'Click Forgot password', expect: ['An email is sent'] }],
    }])
    expect(text).not.toContain('0.1')
    expect(new URL(sent[0].path, 'http://x').searchParams.get('includeInactive')).toBe('true')
  })

  it('marks one kept after its source was deleted', async () => {
    routes[`GET ${APP}/candidates`] = () => ({
      body: [
        { _id: 'pt-1', name: 'Edited, from a deleted reference', referenceDocId: null, wasOrphaned: true, userEdited: true },
        { _id: 'pt-2', name: 'From a reference still there', referenceDocId: 'doc-2', wasOrphaned: false },
      ],
    })
    const { data } = await call('list_proposed_tests', { workspaceId: 'w1', appId: 'a1' })
    expect(data.proposedTests[0]).toMatchObject({ id: 'pt-1', sourceDeleted: true, edited: true })
    expect(data.proposedTests[0].fromReference).toBeUndefined()
    expect(data.proposedTests[1].sourceDeleted).toBeUndefined()
  })

  it('adds one, turning plain steps into the API\'s step shape', async () => {
    routes[`POST ${APP}/candidates`] = s => ({ status: 201, body: { _id: 'pt-2', source: 'user-created', ...(s.body as object) } })
    const { data } = await call('add_proposed_test', {
      workspaceId: 'w1', appId: 'a1', name: 'Sign in', description: 'A user signs in.',
      steps: [{ perform: 'Enter the email', expect: ['The password field shows'] }],
    })
    expect(sent[0].body).toEqual({
      name: 'Sign in', description: 'A user signs in.',
      steps: [{ perform: 'Enter the email', expect: [{ kind: 'freeform', description: 'The password field shows' }] }],
    })
    expect(data).toMatchObject({ id: 'pt-2', addedBy: 'person' })
  })

  it('edits only the fields given, and can clear a priority and restore one', async () => {
    routes[`PATCH ${APP}/candidates/pt-1`] = s => ({ body: { _id: 'pt-1', name: 'Reset a password', ...(s.body as object) } })
    await call('edit_proposed_test', { workspaceId: 'w1', appId: 'a1', proposedTestId: 'pt-1', priority: null, restore: true })
    expect(sent[0].body).toEqual({ priority: null, active: true })
  })

  it('proposes again for one reference, or for all', async () => {
    routes[`POST ${APP}/reference-docs/doc-1/re-propose`] = () => ({ status: 202, body: {} })
    routes[`POST ${APP}/candidates/re-propose-all`] = () => ({ status: 202, body: {} })
    expect((await call('propose_tests', { workspaceId: 'w1', appId: 'a1', referenceId: 'doc-1' })).data).toEqual({ started: true })
    expect((await call('propose_tests', { workspaceId: 'w1', appId: 'a1' })).data).toEqual({ started: true })
    expect(sent.map(s => s.path)).toEqual([`${APP}/reference-docs/doc-1/re-propose`, `${APP}/candidates/re-propose-all`])
  })
})

describe('references', () => {
  const DOC = {
    id: 'doc-1', filename: 'Password reset story.md', text: 'THE FULL TEXT OF THE STORY', effectiveKind: 'requirements',
    origin: 'upload', extractionStatus: 'done', candidateCount: 3, sizeBytes: 26, uploadedAt: '2026-11-14T10:00:00.000Z',
  }

  it('lists them without their text', async () => {
    routes[`GET ${APP}`] = () => ({ body: { _id: 'a1', name: 'Shop', referenceDocs: [DOC], issueTracking: { token: 'ghp_leftover' } } })
    const { data, text } = await call('list_references', { workspaceId: 'w1', appId: 'a1' })
    expect(data.references).toEqual([{
      id: 'doc-1', name: 'Password reset story.md', type: 'requirements', testKinds: 'default', from: 'file', reading: 'done',
      proposedTests: 3, sizeBytes: 26, addedAt: '2026-11-14T10:00:00.000Z',
    }])
    expect(text).not.toContain('THE FULL TEXT')
    expect(text).not.toContain('ghp_leftover')
  })

  it('shows the test kinds a reference chose, and when its proposed tests may be out of date', async () => {
    routes[`GET ${APP}`] = () => ({
      body: {
        referenceDocs: [
          { ...DOC, effectiveKind: 'defects', proposerIntents: ['negative', 'edge-case'], suggestionsStale: true },
          // A stored empty list is the default, as the server reads it.
          { ...DOC, id: 'doc-2', proposerIntents: [] },
        ],
      },
    })
    const { data } = await call('list_references', { workspaceId: 'w1', appId: 'a1' })
    expect(data.references[0]).toMatchObject({ type: 'defects', testKinds: ['negative', 'edge-case'], proposedTestsMayBeOutOfDate: true })
    expect(data.references[1]).toMatchObject({ id: 'doc-2', testKinds: 'default' })
    expect(data.references[1].proposedTestsMayBeOutOfDate).toBeUndefined()
  })

  it('says who set each type: a person, a suggestion, or nobody yet', async () => {
    routes[`GET ${APP}`] = () => ({
      body: {
        referenceDocs: [
          { ...DOC, id: 'chosen', effectiveKind: 'defects', kindSource: 'user' },
          { ...DOC, id: 'suggested', effectiveKind: 'requirements', kindSource: 'suggested' },
          // A re-read keeps the last suggestion until it finishes.
          { ...DOC, id: 'rereading', effectiveKind: 'requirements', kindSource: 'suggested', extractionStatus: 'extracting' },
          { ...DOC, id: 'reading', effectiveKind: 'reference', kindSource: 'none', extractionStatus: 'extracting' },
          { ...DOC, id: 'failed', effectiveKind: 'reference', kindSource: 'none', extractionStatus: 'failed' },
          { ...DOC, id: 'read-no-suggestion', effectiveKind: 'reference', kindSource: 'none' },
        ],
      },
    })
    const { data } = await call('list_references', { workspaceId: 'w1', appId: 'a1' })
    const byId = Object.fromEntries(data.references.map((r: { id: string; type: string; typeSetBy: string }) => [r.id, [r.type, r.typeSetBy]]))
    expect(byId).toEqual({
      chosen: ['defects', 'person'],
      suggested: ['requirements', 'suggestion'],
      rereading: ['requirements', 'suggestion'],
      reading: ['reference', 'nobody'],
      failed: ['reference', 'nobody'],
      'read-no-suggestion': ['reference', 'nobody'],
    })
  })

  it('shows how far a read still going has got, and when a retry runs', async () => {
    const parts = Array.from({ length: 15 }, (_, i) => `p${i}`)
    routes[`GET ${APP}`] = () => ({
      body: {
        referenceDocs: [
          { ...DOC, id: 'rounds', extractionStatus: 'extracting', readProgress: { partIds: parts, partsDone: 6, roundSize: 6 } },
          { ...DOC, id: 'finding', extractionStatus: 'extracting', readProgress: { partIds: [], partsDone: 0, roundSize: 6 } },
          // Waiting its turn to carry on from where a stopped read got to.
          { ...DOC, id: 'queued', extractionStatus: 'pending', readProgress: { partIds: parts, partsDone: 12, roundSize: 3 } },
          {
            ...DOC, id: 'retrying', extractionStatus: 'retrying', extractionRetryAt: '2026-11-16T20:05:00.000Z',
            readProgress: { partIds: parts, partsDone: 6, roundSize: 3 },
          },
          // A read that has not started its rounds has saved no progress.
          { ...DOC, id: 'starting', extractionStatus: 'extracting' },
        ],
      },
    })
    const { data } = await call('list_references', { workspaceId: 'w1', appId: 'a1' })
    const [rounds, finding, queued, retrying, starting] = data.references
    expect(rounds.readProgress).toBe('6 of 15 parts read')
    expect(finding.readProgress).toBe('finding the parts to read')
    expect(queued.readProgress).toBe('12 of 15 parts read')
    expect(retrying).toMatchObject({ readProgress: '6 of 15 parts read', retryAt: '2026-11-16T20:05:00.000Z' })
    expect(starting.readProgress).toBeUndefined()
    for (const doc of [rounds, finding, queued, starting]) expect(doc.retryAt).toBeUndefined()
  })

  it('shows no progress and no retry time once a read is done or failed', async () => {
    const leftover = { partIds: ['p1', 'p2', 'p3'], partsDone: 2, roundSize: 1 }
    routes[`GET ${APP}`] = () => ({
      body: {
        referenceDocs: [
          { ...DOC, id: 'done', extractionStatus: 'done', readProgress: leftover },
          // A failed read keeps its progress so it can carry on later.
          { ...DOC, id: 'failed', extractionStatus: 'failed', readProgress: leftover, extractionRetryAt: '2026-11-16T20:05:00.000Z' },
        ],
      },
    })
    const { data } = await call('list_references', { workspaceId: 'w1', appId: 'a1' })
    for (const doc of data.references) {
      expect(doc.readProgress, doc.id).toBeUndefined()
      expect(doc.retryAt, doc.id).toBeUndefined()
    }
  })

  it.each([
    ['add_reference', `POST ${APP}/reference-docs`, { name: 'Password reset story', content: 'A user resets it.' }],
    ['add_reference_link', `POST ${APP}/reference-docs/link`, { url: 'https://example.com/spec' }],
  ])('%s replies with the type and who set it', async (tool, route, args) => {
    // The add routes' reply: a new reference, not read yet.
    routes[route] = () => ({
      status: 201,
      body: { id: 'doc-9', filename: 'Password reset story.md', extractionStatus: 'pending', effectiveKind: 'reference', kindSource: 'none' },
    })
    const { data } = await call(tool, { workspaceId: 'w1', appId: 'a1', ...args })
    expect(data).toMatchObject({ id: 'doc-9', type: 'reference', typeSetBy: 'nobody', reading: 'pending' })
    expect(data.readProgress).toBeUndefined()
  })

  it('sends pasted text as a Markdown file in the upload field', async () => {
    routes[`POST ${APP}/reference-docs`] = () => ({ status: 201, body: { ...DOC, text: undefined } })
    await call('add_reference', { workspaceId: 'w1', appId: 'a1', name: 'Password reset story', content: '# Reset\nA user resets it.' })
    expect(sent[0].body).toEqual({ file: { filename: 'Password reset story.md', type: 'text/markdown', text: '# Reset\nA user resets it.' } })
    // The form sets its own content type.
    expect(sent[0].headers['content-type']).toBeUndefined()
  })

  it('keeps a .txt name as plain text', async () => {
    routes[`POST ${APP}/reference-docs`] = () => ({ status: 201, body: DOC })
    await call('add_reference', { workspaceId: 'w1', appId: 'a1', name: 'notes.txt', content: 'plain' })
    expect(sent[0].body).toEqual({ file: { filename: 'notes.txt', type: 'text/plain', text: 'plain' } })
  })

  it('refuses a link that is not a web address, without calling the API', async () => {
    const { isError } = await call('add_reference_link', { workspaceId: 'w1', appId: 'a1', url: 'file:///etc/passwd' })
    expect(isError).toBe(true)
    expect(sent).toHaveLength(0)
  })

  it('says when the proposed tests may be out of date after a refresh', async () => {
    routes[`POST ${APP}/reference-docs/doc-1/refresh`] = () => ({ body: { suggestionsStale: true } })
    const { data } = await call('refresh_reference', { workspaceId: 'w1', appId: 'a1', referenceId: 'doc-1' })
    expect(data).toEqual({ refreshed: true, proposedTestsMayBeOutOfDate: true })
  })
})

describe('edit_reference', () => {
  const DOC = {
    id: 'doc-1', filename: 'Bad input rules.md', text: 'THE FULL TEXT', effectiveKind: 'requirements', origin: 'upload',
    extractionStatus: 'done', candidateCount: 4,
  }
  /** The app as the API has it after the edit: the PATCH answers the app
   * without a resolved type, so the tool reads it back. */
  function editedTo(changes: Record<string, unknown>) {
    routes[`PATCH ${APP}/reference-docs/doc-1`] = () => ({ body: { _id: 'a1', referenceDocs: [{ ...DOC, effectiveKind: undefined }] } })
    routes[`GET ${APP}`] = () => ({ body: { _id: 'a1', referenceDocs: [{ ...DOC, ...changes }] } })
  }

  it('sets the type and the test kinds, then shows the reference as list_references does', async () => {
    editedTo({ effectiveKind: 'defects', kindSource: 'user', proposerIntents: ['negative', 'edge-case'], suggestionsStale: true })
    const { data, text } = await call('edit_reference', {
      workspaceId: 'w1', appId: 'a1', referenceId: 'doc-1', type: 'defects', testKinds: ['negative', 'edge-case'],
    })
    expect(sent[0]).toMatchObject({ method: 'PATCH', path: `${APP}/reference-docs/doc-1`, body: { kind: 'defects', proposerIntents: ['negative', 'edge-case'] } })
    expect(data).toMatchObject({
      id: 'doc-1', type: 'defects', typeSetBy: 'person', testKinds: ['negative', 'edge-case'], proposedTestsMayBeOutOfDate: true, proposedTests: 4,
    })
    expect(text).not.toContain('THE FULL TEXT')
  })

  it('goes back to the default kinds with null, leaving the type out of the request', async () => {
    editedTo({})
    const { data } = await call('edit_reference', { workspaceId: 'w1', appId: 'a1', referenceId: 'doc-1', testKinds: null })
    expect(sent[0].body).toEqual({ proposerIntents: null })
    expect(data).toMatchObject({ testKinds: 'default' })
  })

  it('leaves the test kinds out of the request when only the type is sent', async () => {
    editedTo({ effectiveKind: 'reference' })
    await call('edit_reference', { workspaceId: 'w1', appId: 'a1', referenceId: 'doc-1', type: 'reference' })
    expect(sent[0].body).toEqual({ kind: 'reference' })
  })

  it.each([
    ['neither setting', {}],
    ['no test kinds', { testKinds: [] }],
    ['a test kind that does not exist', { testKinds: ['smoke'] }],
    ['a type that does not exist', { type: 'spec' }],
  ])('refuses %s, without calling the API', async (_case, settings) => {
    editedTo({})
    const { isError } = await call('edit_reference', { workspaceId: 'w1', appId: 'a1', referenceId: 'doc-1', ...settings })
    expect(isError).toBe(true)
    expect(sent).toHaveLength(0)
  })

  it.each([
    [403, "Workspace role 'viewer' cannot perform 'applications.write'"],
    [404, 'Reference document not found'],
  ])('passes on the API refusal (%i) and reads nothing back', async (status, error) => {
    routes[`PATCH ${APP}/reference-docs/doc-1`] = () => ({ status, body: { error } })
    const { isError, text } = await call('edit_reference', { workspaceId: 'w1', appId: 'a1', referenceId: 'doc-1', type: 'defects' })
    expect(isError).toBe(true)
    expect(text).toBe(error)
    expect(sent).toHaveLength(1)
  })

  it('still says the edit was saved when the reference cannot be read back', async () => {
    routes[`PATCH ${APP}/reference-docs/doc-1`] = () => ({ body: { _id: 'a1', referenceDocs: [DOC] } })
    routes[`GET ${APP}`] = () => ({ status: 500, body: { error: 'Failed to fetch application' } })
    const { isError, data } = await call('edit_reference', { workspaceId: 'w1', appId: 'a1', referenceId: 'doc-1', type: 'defects' })
    expect(isError).toBe(false)
    expect(data).toEqual({ edited: true, referenceId: 'doc-1' })
  })
})

describe('delete_reference', () => {
  it('deletes the reference', async () => {
    routes[`DELETE ${APP}/reference-docs/doc-1`] = () => ({ status: 204 })
    const { data } = await call('delete_reference', { workspaceId: 'w1', appId: 'a1', referenceId: 'doc-1' })
    expect(sent[0]).toMatchObject({ method: 'DELETE', path: `${APP}/reference-docs/doc-1` })
    expect(data).toEqual({ deleted: true, referenceId: 'doc-1' })
  })

  it.each([
    [404, 'Reference document not found'],
    [404, 'Application not found'],
    [403, "Workspace role 'viewer' cannot perform 'applications.write'"],
  ])('passes on the API refusal (%i: %s)', async (status, error) => {
    routes[`DELETE ${APP}/reference-docs/doc-1`] = () => ({ status, body: { error } })
    const { isError, text } = await call('delete_reference', { workspaceId: 'w1', appId: 'a1', referenceId: 'doc-1' })
    expect(isError).toBe(true)
    expect(text).toBe(error)
  })

  it('says it cannot be undone, and to confirm with the person first', async () => {
    const { tools } = await (await connect()).listTools()
    const tool = tools.find(t => t.name === 'delete_reference')
    expect(tool?.description).toMatch(/cannot be undone, so confirm with the person first/)
    expect(tool?.annotations?.destructiveHint).toBe(true)
  })
})

/** A reference whose read finished, with found items, by the screen's
 * rules unless a test overrides a field. */
function readReference(over: Record<string, unknown> = {}) {
  return {
    id: 'doc-1', filename: 'requirements.md', extractionStatus: 'done', effectiveKind: 'requirements',
    contentHash: 'h1', partsContentHash: 'h1',
    parts: [
      { id: 'p1', title: 'Reset a password', quote: 'Users can reset a forgotten password.' },
      { id: 'p2', title: 'Lock after five tries', quote: 'Five wrong passwords lock the account.' },
    ],
    ...over,
  }
}

describe('reviewing what a read found', () => {
  const appWith = (doc: Record<string, unknown>) => () => ({ body: { referenceDocs: [doc] } })

  it.each([
    ['waiting, when a finished read left items nobody confirmed', {}, { review: 'waiting' }],
    ['confirmed, with when, while the list matches the text', { partsConfirmedAt: '2026-11-18T10:00:00.000Z' }, { review: 'confirmed', reviewedAt: '2026-11-18T10:00:00.000Z' }],
    ['read again, when the list was found from older text', { contentHash: 'h2', partsConfirmedAt: '2026-11-18T10:00:00.000Z' }, { review: 'read again' }],
    ['read again, when an item has no quoted passage', { parts: [{ id: 'p1', title: 'Reset a password' }] }, { review: 'read again' }],
    ['waiting, after a failed read that left items, as the screen\'s row allows', { extractionStatus: 'failed' }, { review: 'waiting' }],
  ])('shows the review as %s', async (_name, over, expected) => {
    routes[`GET ${APP}`] = appWith(readReference(over))
    const { data } = await call('list_references', { workspaceId: 'w1', appId: 'a1' })
    expect(data.references[0]).toMatchObject(expected)
  })

  it.each([
    ['the read is still going', { extractionStatus: 'extracting' }],
    ['no found item is still in the reference', { parts: [{ id: 'p1', title: 'Gone', quote: 'q', missingFromSourceAt: '2026-11-18T10:00:00.000Z' }] }],
  ])('shows no review while %s', async (_name, over) => {
    routes[`GET ${APP}`] = appWith(readReference(over))
    const { data } = await call('list_references', { workspaceId: 'w1', appId: 'a1' })
    expect(data.references[0].review).toBeUndefined()
  })

  it('shows how many suggestions the test kinds left out, beside the kinds', async () => {
    routes[`GET ${APP}`] = appWith(readReference({ skippedByKindCount: 7, proposerIntents: ['happy-path'] }))
    const { data } = await call('list_references', { workspaceId: 'w1', appId: 'a1' })
    expect(data.references[0]).toMatchObject({ leftOutByTestKinds: 7, testKinds: ['happy-path'] })
  })

  it('keeps a left-out count of zero, which differs from a read with no kinds applied', async () => {
    routes[`GET ${APP}`] = () => ({ body: { referenceDocs: [readReference({ skippedByKindCount: 0 }), readReference({ id: 'doc-2' })] } })
    const { data } = await call('list_references', { workspaceId: 'w1', appId: 'a1' })
    expect(data.references[0].leftOutByTestKinds).toBe(0)
    expect(data.references[1]).not.toHaveProperty('leftOutByTestKinds')
  })

  it('shows an item with no quote as not kept, as the screen does', async () => {
    routes[`GET ${APP}`] = appWith(readReference({ parts: [{ id: 'p1', title: 'No quote' }, { id: 'p2', title: 'Quoted', quote: 'q' }] }))
    const { data } = await call('list_reference_items', { workspaceId: 'w1', appId: 'a1', referenceId: 'doc-1' })
    expect(data.items.map((i: { id: string; kept: boolean }) => [i.id, i.kept])).toEqual([['p1', false], ['p2', true]])
  })

  it('lists the items still in the reference, cleaned, with whether each is kept and the list version', async () => {
    routes[`GET ${APP}`] = appWith(readReference({
      parts: [
        { id: 'p1', title: 'Reset a password', quote: 'Send the code to ops@example.com?token=abc123', excluded: true },
        { id: 'p2', title: 'Lock after five tries', quote: 'Five wrong passwords lock the account.' },
        { id: 'p3', title: 'Gone from the text', quote: 'q', missingFromSourceAt: '2026-11-18T10:00:00.000Z' },
      ],
    }))
    const { data, text } = await call('list_reference_items', { workspaceId: 'w1', appId: 'a1', referenceId: 'doc-1' })
    expect(data).toMatchObject({ referenceId: 'doc-1', review: 'waiting', listVersion: 'h1', total: 2, page: 1, pages: 1 })
    expect(data.items.map((i: { id: string; kept: boolean }) => [i.id, i.kept])).toEqual([['p1', false], ['p2', true]])
    expect(text).not.toContain('abc123')
  })

  it('pages a long list, 50 items a page, so every item can be read', async () => {
    const parts = Array.from({ length: 60 }, (_, i) => ({ id: `p${i}`, title: `Item ${i}`, quote: `Passage ${i}` }))
    routes[`GET ${APP}`] = appWith(readReference({ parts }))
    const first = await call('list_reference_items', { workspaceId: 'w1', appId: 'a1', referenceId: 'doc-1' })
    const second = await call('list_reference_items', { workspaceId: 'w1', appId: 'a1', referenceId: 'doc-1', page: 2 })
    expect(first.data).toMatchObject({ total: 60, page: 1, pages: 2 })
    expect(first.data.items).toHaveLength(50)
    expect(second.data.items.map((i: { id: string }) => i.id)).toEqual(Array.from({ length: 10 }, (_, i) => `p${50 + i}`))
  })

  it('says why a list must be read again before it can be confirmed', async () => {
    routes[`GET ${APP}`] = appWith(readReference({ contentHash: 'h2' }))
    const { data } = await call('list_reference_items', { workspaceId: 'w1', appId: 'a1', referenceId: 'doc-1' })
    expect(data).toMatchObject({ review: 'read again', readAgain: expect.stringMatching(/changed after this list was found/) })
  })

  it('confirms through the screen\'s route, naming every item, and reports what was kept, cleared and archived', async () => {
    routes[`GET ${APP}`] = appWith(readReference())
    routes[`POST ${APP}/reference-docs/doc-1/confirm-parts`] = () => ({ body: { kept: 1, excluded: 1, archived: 3 } })
    const { data } = await call('confirm_reference_items', {
      workspaceId: 'w1', appId: 'a1', referenceId: 'doc-1', listVersion: 'h1', keep: ['p1'], clear: ['p2'], type: 'requirements',
    })
    expect(sent.find(s => s.method === 'POST')).toMatchObject({
      path: `${APP}/reference-docs/doc-1/confirm-parts`,
      body: { keptPartIds: ['p1'], partsContentHash: 'h1', kind: 'requirements' },
    })
    expect(data).toEqual({ confirmed: true, referenceId: 'doc-1', type: 'requirements', kept: 1, cleared: 1, proposedTestsArchived: 3 })
  })

  it.each([
    ['an item is in neither list', { keep: ['p1'], clear: [] }, /2 is|1 is in neither: p2/],
    ['an id is not in the current list', { keep: ['p1', 'p9'], clear: ['p2'] }, /not in the current list: p9/],
    ['an item is in both lists', { keep: ['p1', 'p2'], clear: ['p2'] }, /both kept and cleared: p2/],
    ['an item is named twice', { keep: ['p1', 'p1'], clear: ['p2'] }, /Named more than once: p1/],
  ])('refuses, sending nothing, when %s', async (_name, lists, message) => {
    routes[`GET ${APP}`] = appWith(readReference())
    const { isError, text } = await call('confirm_reference_items', { workspaceId: 'w1', appId: 'a1', referenceId: 'doc-1', listVersion: 'h1', ...lists })
    expect(isError).toBe(true)
    expect(text).toMatch(message)
    expect(sent.some(s => s.method === 'POST')).toBe(false)
  })

  it('still needs every item named when the status says a read is going, since the API may confirm anyway', async () => {
    routes[`GET ${APP}`] = appWith(readReference({ extractionStatus: 'extracting' }))
    const { isError, text } = await call('confirm_reference_items', { workspaceId: 'w1', appId: 'a1', referenceId: 'doc-1', listVersion: 'h1', keep: [], clear: [] })
    expect(isError).toBe(true)
    expect(text).toMatch(/2 are in neither: p1, p2/)
    expect(sent.some(s => s.method === 'POST')).toBe(false)
  })

  it('still refuses a list that must be read again when the status says a read is going', async () => {
    routes[`GET ${APP}`] = appWith(readReference({
      extractionStatus: 'extracting',
      parts: [{ id: 'p1', title: 'No quote' }, { id: 'p2', title: 'Quoted', quote: 'q' }],
    }))
    const { isError, text } = await call('confirm_reference_items', { workspaceId: 'w1', appId: 'a1', referenceId: 'doc-1', listVersion: 'h1', keep: ['p1', 'p2'], clear: [] })
    expect(isError).toBe(true)
    expect(text).toMatch(/no quoted passage/)
    expect(sent.some(s => s.method === 'POST')).toBe(false)
  })

  it('confirms when the status says a read is going but the API finds no read running', async () => {
    routes[`GET ${APP}`] = appWith(readReference({ extractionStatus: 'extracting' }))
    routes[`POST ${APP}/reference-docs/doc-1/confirm-parts`] = () => ({ body: { kept: 1, excluded: 1, archived: 0 } })
    const { data } = await call('confirm_reference_items', { workspaceId: 'w1', appId: 'a1', referenceId: 'doc-1', listVersion: 'h1', keep: ['p1'], clear: ['p2'] })
    expect(sent.find(s => s.method === 'POST')).toMatchObject({ body: { keptPartIds: ['p1'], partsContentHash: 'h1' } })
    expect(data).toMatchObject({ confirmed: true, kept: 1, cleared: 1 })
  })

  it('refuses, sending nothing, when the list must be read again', async () => {
    routes[`GET ${APP}`] = appWith(readReference({ parts: [{ id: 'p1', title: 'No quote' }] }))
    const { isError, text } = await call('confirm_reference_items', { workspaceId: 'w1', appId: 'a1', referenceId: 'doc-1', listVersion: 'h1', keep: ['p1'], clear: [] })
    expect(isError).toBe(true)
    expect(text).toMatch(/no quoted passage/)
    expect(sent.some(s => s.method === 'POST')).toBe(false)
  })

  it.each([
    [409, 'This document is still being read. Review it when the read finishes.', { extractionStatus: 'extracting' }],
    [409, 'This document changed since you opened the list. Open it again to review.', {}],
    [403, "Workspace role 'reviewer' cannot perform 'applications.write'", {}],
  ])('passes on the API refusal (%i: %s)', async (status, error, over) => {
    routes[`GET ${APP}`] = appWith(readReference(over))
    routes[`POST ${APP}/reference-docs/doc-1/confirm-parts`] = () => ({ status, body: { error } })
    const { isError, text } = await call('confirm_reference_items', { workspaceId: 'w1', appId: 'a1', referenceId: 'doc-1', listVersion: 'h1', keep: ['p1'], clear: ['p2'] })
    expect(isError).toBe(true)
    expect(text).toBe(error)
  })

  it('says confirming archives the cleared items\' proposed tests, and to check with the person first', async () => {
    const { tools } = await (await connect()).listTools()
    const tool = tools.find(t => t.name === 'confirm_reference_items')
    expect(tool?.description).toMatch(/all their active proposed tests are archived, edited ones and ones tests were made from included, so check with the person first/)
    expect(tool?.annotations?.destructiveHint).toBe(true)
  })
})

/** A zip of a team's Playwright tests, as the API sends it once its read
 * has finished: its items are its tests, which never have a quoted passage,
 * before a read or after one. */
function existingTests(over: Record<string, unknown> = {}) {
  return {
    id: 'zip-1', filename: 'acme-tests.zip', contents: 'existing-tests', origin: 'upload', proposePer: 'file',
    extractionStatus: 'done', effectiveKind: 'reference', kindSource: 'none', candidateCount: 2,
    contentHash: 'h1', partsContentHash: 'h1',
    parts: [
      { id: 'p1', title: 'tests/login.spec.ts', sourceTest: { file: 'tests/login.spec.ts' } },
      { id: 'p2', title: 'tests/cart.spec.ts', sourceTest: { file: 'tests/cart.spec.ts' } },
    ],
    ...over,
  }
}

describe('a zip of existing tests', () => {
  const appWith = (doc: Record<string, unknown>) => () => ({ body: { referenceDocs: [doc] } })

  it('says which half each item is of a test split for running signed in and signed out', async () => {
    routes[`GET ${APP}`] = appWith(existingTests({ parts: [
      { id: 'p1', title: 'tests/login.spec.ts', sourceTest: { file: 'tests/login.spec.ts', signedIn: true } },
      { id: 'p1-out', title: 'tests/login.spec.ts (signed out)', sourceTest: { file: 'tests/login.spec.ts', signedIn: false } },
      { id: 'p2', title: 'tests/cart.spec.ts', sourceTest: { file: 'tests/cart.spec.ts' } },
    ] }))
    const items = await call('list_reference_items', { workspaceId: 'w1', appId: 'a1', referenceId: 'zip-1' })
    expect(items.data.items).toEqual([
      { id: 'p1', title: 'tests/login.spec.ts', runs: 'signed in' },
      { id: 'p1-out', title: 'tests/login.spec.ts (signed out)', runs: 'signed out' },
      { id: 'p2', title: 'tests/cart.spec.ts' },
    ])
  })

  it('has nothing to review, so an agent is never sent to read it again', async () => {
    routes[`GET ${APP}`] = appWith(existingTests())
    const listed = await call('list_references', { workspaceId: 'w1', appId: 'a1' })
    expect(listed.data.references).toEqual([{
      id: 'zip-1', name: 'acme-tests.zip', contents: 'existing-tests', type: 'reference', typeSetBy: 'nobody', from: 'file',
      reading: 'done', proposedTests: 2,
    }])
    const items = await call('list_reference_items', { workspaceId: 'w1', appId: 'a1', referenceId: 'zip-1' })
    expect(items.data).toEqual({
      referenceId: 'zip-1', total: 2, page: 1, pages: 1,
      items: [{ id: 'p1', title: 'tests/login.spec.ts' }, { id: 'p2', title: 'tests/cart.spec.ts' }],
    })
    const confirmed = await call('confirm_reference_items', {
      workspaceId: 'w1', appId: 'a1', referenceId: 'zip-1', listVersion: 'h1', keep: ['p1', 'p2'], clear: [],
    })
    expect(confirmed.isError).toBe(true)
    expect(confirmed.text).toMatch(/nothing to confirm/)
    expect(sent.every(s => s.method === 'GET')).toBe(true)
    for (const { text } of [listed, items, confirmed]) expect(text).not.toMatch(/again/i)
  })

  it.each([
    ['its read failed', { extractionStatus: 'failed' }],
    ['it was marked out of date by an edit of its test kinds', { suggestionsStale: true, staleReason: 'settings', proposerIntents: ['negative'] }],
    ['its list was found from older text', { contentHash: 'h2' }],
  ])('still shows no review, test kinds or out-of-date mark when %s', async (_name, over) => {
    routes[`GET ${APP}`] = appWith(existingTests(over))
    const { data } = await call('list_references', { workspaceId: 'w1', appId: 'a1' })
    for (const key of ['review', 'testKinds', 'proposedTestsMayBeOutOfDate']) expect(data.references[0]).not.toHaveProperty(key)
  })

  it('passes on the API refusing to give it test kinds', async () => {
    const error = "Existing tests have no kinds to choose. Each one is proposed as your team wrote it."
    routes[`PATCH ${APP}/reference-docs/zip-1`] = () => ({ status: 400, body: { error } })
    const { isError, text } = await call('edit_reference', { workspaceId: 'w1', appId: 'a1', referenceId: 'zip-1', testKinds: ['negative'] })
    expect(isError).toBe(true)
    expect(text).toBe(error)
  })

  it('can still be read again when the person asks', async () => {
    routes[`POST ${APP}/reference-docs/zip-1/re-propose`] = () => ({ status: 202, body: {} })
    expect((await call('propose_tests', { workspaceId: 'w1', appId: 'a1', referenceId: 'zip-1' })).data).toEqual({ started: true })
  })
})

describe('descriptions', () => {
  it('say propose_tests removes proposed tests only from the named reference, or every reference', async () => {
    const { tools } = await (await connect()).listTools()
    const tool = tools.find(t => t.name === 'propose_tests')
    expect(tool?.description).toMatch(/from the named reference, or from every reference when none is named/)
  })

  it('say an existing-tests zip has nothing to review, and what reading one again does', async () => {
    const { tools } = await (await connect()).listTools()
    const byName = Object.fromEntries(tools.map(t => [t.name, t.description ?? '']))
    for (const name of ['list_references', 'list_reference_items']) expect(byName[name], name).toMatch(/reference of existing tests .*nothing to review/)
    expect(byName.edit_reference).toMatch(/reference of existing tests has no test kinds/)
    expect(byName.propose_tests).toMatch(/reference of existing tests keeps its proposed tests/)
    expect(byName.propose_tests).toMatch(/nobody edited is rewritten in place, even one a test was made from/)
    expect(byName.propose_tests).toMatch(/Each test in it that OttoTester can read is read and paid for again/)
    expect(byName.propose_tests).toMatch(/only when the person asks or its read failed/)
    expect(byName.propose_tests).toMatch(/Leaving out referenceId reads those again too/)
  })

  it('say which tools spend AI credits, and that proposing again removes untouched ones', async () => {
    const { tools } = await (await connect()).listTools()
    const byName = Object.fromEntries(tools.map(t => [t.name, t.description ?? '']))
    for (const name of ['add_reference', 'add_reference_link', 'propose_tests']) expect(byName[name]).toMatch(/AI credits/)
    expect(byName.add_proposed_test).toMatch(/no AI credits/)
    expect(byName.propose_tests).toMatch(/removes the proposed tests nobody edited or used/)
  })

  it('say a type is suggested on finishing a read, that a person\'s choice wins, and that a long read goes a few parts at a time', async () => {
    const { tools } = await (await connect()).listTools()
    const byName = Object.fromEntries(tools.map(t => [t.name, t.description ?? '']))
    for (const name of ['list_references', 'add_reference']) {
      expect(byName[name], name).toMatch(/OttoTester suggest/)
      expect(byName[name], name).toMatch(/choice .*wins/)
      expect(byName[name], name).toMatch(/read a few parts at a time/)
    }
  })
})
