/**
 * Team lifecycle and queries — the only module that imports the
 * `Team` Mongoose model.
 *
 * Mirrors the shape of `domain/workspaces/memberships/workspaceMembershipRepository.ts`
 * (named function exports, no class; typed errors for the
 * route-friendly 409 / 404 translations).
 *
 * Teams are org-scoped (every team belongs to exactly one org) and
 * flat (no nested teams). The unique index on `(orgId, name)` means a
 * team name is unique WITHIN an org — Acme's "Engineering" and
 * Globex's "Engineering" coexist without collision.
 *
 * Deletion: the caller is responsible for invoking the cascade hooks
 * before `deleteTeam`. The two cascade hooks that fire together on
 * team delete are:
 *
 *   1. `cascadeOnTeamDelete` from `domain/workspaces/memberships/cascade.ts`
 *      — removes every team-mediated `WorkspaceMembership` row.
 *   2. `cascadeOnTeamDelete` from `domain/teams/cascade.ts`
 *      — removes every `TeamMember` row for the team.
 *
 * After both cascades succeed, the route deletes the `Team` row
 * itself. See `routes/teams.ts` for the composition.
 */
import { randomUUID } from 'crypto'
import { Team, type ITeam } from '@server/db/models/Team.js'

// ── Types ────────────────────────────────────────────────────────────

export interface CreateTeamInput {
  orgId: string
  name: string
  description?: string
  createdBy: string
  /** Override the generated UUID. Tests + future workspace-creator
   * auto-team flows. */
  _id?: string
}

export interface UpdateTeamInput {
  name?: string
  description?: string
}

/** Thrown when create / update would violate the unique-(orgId, name)
 * invariant on the teams collection. The route handler translates this
 * to a 409 with a friendly body instead of leaking the Mongo
 * duplicate-key error shape. */
export class TeamNameAlreadyExistsError extends Error {
  readonly orgId: string
  readonly name: string
  constructor(orgId: string, name: string) {
    super(`A team named '${name}' already exists in this org.`)
    this.name = 'TeamNameAlreadyExistsError'
    this.orgId = orgId
    // intentional shadow: keep .name as the error class name; the
    // input team name is preserved on the instance for callers.
    ;(this as Record<string, unknown>).teamName = name
  }
}

/** Thrown when update / delete target a team id with no existing
 * row. Routes catch and translate to 404. Throwing rather than
 * returning null is load-bearing for `auditedAction` correctness —
 * a return-of-null records as `result: 'success'`, masking the
 * miss. Same pattern as the WorkspaceMembership repo errors. */
export class TeamNotFoundError extends Error {
  readonly teamId: string
  constructor(teamId: string) {
    super(`Team '${teamId}' not found.`)
    this.name = 'TeamNotFoundError'
    this.teamId = teamId
  }
}

// ── Reads ─────────────────────────────────────────────────────────────

/** Returns the team or null. */
export async function getTeamById(teamId: string): Promise<ITeam | null> {
  return Team.findById(teamId).exec()
}

/** Lists every team in the org, sorted by createdAt for stable order
 * (matches the listWorkspacesInOrg shape). */
export async function listTeamsInOrg(orgId: string): Promise<ITeam[]> {
  return Team.find({ orgId }).sort({ createdAt: 1 }).exec()
}

// ── Writes ────────────────────────────────────────────────────────────

/** Create a fresh team. Throws `TeamNameAlreadyExistsError` on
 * duplicate name within the org. Caller is responsible for the
 * audit row (the route wraps in `auditedAction`). */
export async function createTeam(input: CreateTeamInput): Promise<ITeam> {
  const _id = input._id ?? randomUUID()
  try {
    const doc = await Team.create({
      _id,
      orgId: input.orgId,
      name: input.name,
      description: input.description,
      createdBy: input.createdBy,
    })
    return doc
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      throw new TeamNameAlreadyExistsError(input.orgId, input.name)
    }
    throw err
  }
}

/** Update an existing team's name / description. Returns the updated
 * doc; throws `TeamNotFoundError` if no row matched,
 * `TeamNameAlreadyExistsError` if the rename would collide with an
 * existing team in the same org. */
export async function updateTeam(
  teamId: string,
  input: UpdateTeamInput,
): Promise<ITeam> {
  const existing = await Team.findById(teamId).exec()
  if (!existing) throw new TeamNotFoundError(teamId)
  if (input.name !== undefined) existing.name = input.name
  if (input.description !== undefined) existing.description = input.description
  try {
    await existing.save()
    return existing
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      throw new TeamNameAlreadyExistsError(existing.orgId, existing.name)
    }
    throw err
  }
}

/** Delete a team. Caller is responsible for invoking the cascade
 * hooks (workspace-membership team-grants AND team members) BEFORE
 * this call. Throws `TeamNotFoundError` if no row matched. */
export async function deleteTeam(teamId: string): Promise<void> {
  const r = await Team.deleteOne({ _id: teamId }).exec()
  if ((r.deletedCount ?? 0) === 0) {
    throw new TeamNotFoundError(teamId)
  }
}

// ── Internals ────────────────────────────────────────────────────────

function isDuplicateKeyError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: number }).code === 11000
}
