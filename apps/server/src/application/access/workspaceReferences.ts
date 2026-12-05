/**
 * Do the ids a write names belong to the workspace it writes in?
 *
 * A record in one workspace holds the ids of other things: a suite names
 * its app, variant and tests, a schedule its variant, a run setup its
 * variant, app and suite, and so on. The routes save those ids from the
 * request body. A scoped model only fixes the record's OWN workspace;
 * nothing stops it naming another workspace's app. And a run started
 * from such a record follows the id wherever it points. So every
 * workspace route that saves one of these ids asks this module first.
 *
 * The answer is a problem to send back, or null:
 *   - 400 when a value is malformed: not a string, an empty string, or
 *     null. A field the caller may clear (a run setup's suite) is left
 *     out by the caller rather than special-cased here.
 *   - 404 when the id is missing OR belongs to another workspace. The two
 *     get the same answer, so a caller learns nothing about other
 *     workspaces.
 * A field left out (`undefined`) is not checked: an update that doesn't
 * touch a reference isn't this module's to refuse.
 *
 * Each lookup is the owning repository's own workspace-scoped find, so
 * there is one definition of "in this workspace" per entity, not a second
 * one here.
 *
 * Lives in `application/access/` because it answers a workspace-access
 * question by reading several domain repositories; a domain module can't
 * own a check that spans five of them. The rejected alternative was an
 * inline check in each route: six routes repeating the same type checks
 * and lookups, which is how the routes came to drift apart in the first
 * place (each checked the one id its author thought of).
 */
import * as applicationRepo from '@server/domain/applications/applicationRepository.js'
import * as variantRepo from '@server/domain/variants/variantRepository.js'
import * as ciIntegrationsRepo from '@server/domain/ci/integrations/index.js'
import * as suiteRepo from '@server/domain/testSuites/suiteRepository.js'
import { testCaseRepo } from '@server/domain/testCases/index.js'
import { findIdsInVariant as findTestDataSetIdsInVariant } from '@server/domain/testDataSets/index.js'

/** The ids one write names. Each key is the KIND of thing it points at,
 * not the request field's name, because the same kind arrives under
 * different names (a CI trigger rule's `integrationId` is a CI
 * connection). Values are taken as sent, unvalidated. */
export interface WorkspaceReferences {
  applicationId?: unknown
  variantId?: unknown
  ciIntegrationId?: unknown
  suiteId?: unknown
  testCaseIds?: unknown
  /** Test Data Sets a run setup picked, with the variant they must belong
   * to. Stricter than "in this workspace": a Set is one variant's, and a
   * Set with no variant belongs to none. */
  testDataSets?: { ids: unknown; variantId: unknown; alreadySaved?: readonly string[] }
}

export interface ReferenceProblem {
  status: 400 | 404
  error: string
}

type ScalarKind = 'applicationId' | 'variantId' | 'ciIntegrationId' | 'suiteId'

/** Plain names for each kind, as a person would say them. Order here is
 * the order problems are reported in. */
const SCALARS: ReadonlyArray<{ kind: ScalarKind; name: string; notFound: string }> = [
  { kind: 'applicationId', name: 'An app', notFound: 'App not found' },
  { kind: 'variantId', name: 'A variant', notFound: 'Variant not found' },
  { kind: 'ciIntegrationId', name: 'A CI connection', notFound: 'CI connection not found' },
  { kind: 'suiteId', name: 'A test suite', notFound: 'Test suite not found' },
]

const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0

/** True when `id` names a `kind` in this workspace. One scoped find each,
 * owned by that entity's repository. */
async function inWorkspace(kind: ScalarKind, id: string, workspaceId: string): Promise<boolean> {
  switch (kind) {
    case 'applicationId':
      return Boolean(await applicationRepo.findOneByIdInWorkspace(id, workspaceId))
    case 'variantId':
      return variantRepo.existsByIdInWorkspace(id, workspaceId)
    case 'ciIntegrationId':
      return Boolean(await ciIntegrationsRepo.findOneByIdInWorkspace(id, workspaceId))
    case 'suiteId':
      return Boolean(await suiteRepo.findOneByIdInWorkspace(id, workspaceId))
  }
}

/** The ids a run setup names, from a create or update body. Both run
 * setup routes (`/run-templates` and `/replay-templates`) save the same
 * fields, so the reading lives here once. A `suiteId` of null, `''` or
 * `'__all__'` means "no one suite" (all tests, or a chosen list) and is
 * not a reference; nor is a null `applicationId`, which the model allows.
 * The setup's test list and candidate picks are not checked: run setups
 * keep deleted tests on purpose, and the run keeps both lists to its own
 * app when it starts (`buildRunRequest`). */
export function runSetupReferences(
  body: Record<string, unknown> | undefined,
  /** The saved setup's variant, on an update: an edit body never carries
   * one, and picked Test Data Sets are checked against it. */
  savedVariantId?: string,
  /** The Sets the saved setup already picks, on an update. Only newly
   * picked ones are checked: a picked Set deleted since stays saved until
   * the tester removes it, and must not stop every other edit. Runs leave
   * it out and say so. */
  savedTestDataSetIds: readonly string[] = [],
): WorkspaceReferences {
  const suiteId = body?.suiteId
  const applicationId = body?.applicationId
  return {
    variantId: body?.variantId,
    applicationId: applicationId === null ? undefined : applicationId,
    suiteId: suiteId === null || suiteId === '' || suiteId === '__all__' ? undefined : suiteId,
    ...(body?.testDataSetIds !== undefined
      ? {
          testDataSets: {
            ids: body.testDataSetIds,
            variantId: body?.variantId ?? savedVariantId,
            alreadySaved: savedTestDataSetIds,
          },
        }
      : {}),
  }
}

/** The problem with the ids a write names, or null when every one it
 * sent is well formed and in `workspaceId`. Every value is checked for
 * shape before any is looked up, so a malformed request costs no reads. */
export async function findReferenceProblem(
  workspaceId: string,
  refs: WorkspaceReferences,
): Promise<ReferenceProblem | null> {
  const sent = SCALARS.filter(s => refs[s.kind] !== undefined)
  for (const s of sent) {
    if (!isId(refs[s.kind])) {
      return { status: 400, error: `${s.name} id must be a non-empty string.` }
    }
  }
  const testCaseIds = refs.testCaseIds
  if (testCaseIds !== undefined && !(Array.isArray(testCaseIds) && testCaseIds.every(isId))) {
    return { status: 400, error: 'Test ids must be a list of non-empty strings.' }
  }
  const setIds = refs.testDataSets?.ids
  if (setIds !== undefined && !(Array.isArray(setIds) && setIds.every(isId))) {
    return { status: 400, error: 'Test Data Set ids must be a list of non-empty strings.' }
  }

  const found = await Promise.all(
    sent.map(s => inWorkspace(s.kind, refs[s.kind] as string, workspaceId)),
  )
  const missing = sent.find((_, i) => !found[i])
  if (missing) return { status: 404, error: missing.notFound }

  if (Array.isArray(testCaseIds) && testCaseIds.length > 0) {
    const ids = testCaseIds as string[]
    const here = new Set(await testCaseRepo.findIdsInWorkspace(workspaceId, ids))
    const absent = ids.find(id => !here.has(id))
    if (absent) return { status: 404, error: `Test '${absent}' not found` }
  }

  const alreadySaved = new Set(refs.testDataSets?.alreadySaved ?? [])
  const newSetIds = Array.isArray(setIds) ? (setIds as string[]).filter(id => !alreadySaved.has(id)) : []
  if (newSetIds.length > 0) {
    const ids = newSetIds
    const variantId = refs.testDataSets?.variantId
    const here = new Set(
      isId(variantId) ? await findTestDataSetIdsInVariant(workspaceId, variantId, ids) : [],
    )
    if (ids.some(id => !here.has(id))) {
      return { status: 404, error: "A picked Test Data Set isn't one of this variant's Sets." }
    }
  }
  return null
}
