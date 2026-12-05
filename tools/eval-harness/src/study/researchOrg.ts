/**
 * Per-user "Research" org bootstrap via HTTP.
 *
 * Mirrors the find-or-create semantics from the earlier server-side
 * draft (which has since been removed), but talks to the public API.
 * The caller is whoever owns the PAT in `StudyApiClient` — the
 * created org is owned by them, costs accumulate against them,
 * `listOrgs` filters by their membership.
 *
 * Multiple-Research-orgs case: the runner refuses to guess which one
 * to spend the caller's money on. The user fixes by renaming or
 * deleting duplicates.
 */
import type { StudyApiClient } from './apiClient.js'

export const RESEARCH_ORG_NAME = 'Research'

export interface ResearchOrg {
  id: string
  name: string
  created: boolean
}

/** Find the user's Research org, or create one if it doesn't exist. */
export async function findOrCreateResearchOrg(client: StudyApiClient): Promise<ResearchOrg> {
  const all = await client.listOrgs()
  const matches = all.filter((o) => o.name === RESEARCH_ORG_NAME)
  if (matches.length === 1) {
    return { id: matches[0]._id, name: matches[0].name, created: false }
  }
  if (matches.length > 1) {
    throw new Error(
      `User is a member of ${matches.length} orgs named '${RESEARCH_ORG_NAME}' ` +
      `(ids: ${matches.map((o) => o._id).join(', ')}). Rename or delete duplicates so the study runner can pick one unambiguously.`,
    )
  }
  const created = await client.createOrg(RESEARCH_ORG_NAME)
  return { id: created._id, name: created.name, created: true }
}
