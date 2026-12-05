/**
 * What a first-time company-sign-in user actually ends up with.
 *
 * Real Mongoose, real `grantMembership`, real settings repository. The
 * mocked version of this test is worthless: the thing that can go wrong
 * is a membership row that does not get written, or gets written with
 * the wrong role, and a mock cannot fail that way.
 *
 * The acceptance criterion behind this is "someone signing in for the
 * first time is added as a reviewer and can read the workspaces the
 * admin picked" — org membership alone renders the no-access screen, so
 * the workspace half is the half that makes the sign-in land anywhere.
 *
 * Mirrors the sibling provisioning harness: skip when Mongo (dev port
 * 27018) is unreachable; isolated database dropped around the run.
 */
import mongoose from 'mongoose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { provisionSsoUser } from '../provisionSsoUser.js'
import { createWorkspace, softDeleteWorkspace } from '@server/domain/workspaces/workspaceRepository.js'
import {
  grantMembership,
  getDirectMembershipForUser,
} from '@server/domain/workspaces/memberships/workspaceMembershipRepository.js'
import { upsertSsoWorkspacesByOrgId } from '@server/domain/orgs/settings/orgSettingsRepository.js'
import { OrganizationSettings } from '@server/db/models/OrganizationSettings.js'

const TEST_DB = 'ottotester-provision-sso-user-integration'
const TEST_URI = `mongodb://localhost:27018/${TEST_DB}`

const ORG = 'org-acme'
const OTHER_ORG = 'org-other'
const USER = 'user-dana'

async function probeMongo(): Promise<boolean> {
  try {
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 1500 })
    return true
  } catch {
    try { await mongoose.disconnect() } catch { /* ignore */ }
    return false
  }
}

const mongoReachable = await probeMongo()
if (!mongoReachable) {
  // eslint-disable-next-line no-console
  console.warn(`[provisionSsoUser.integration] Mongo not reachable at ${TEST_URI} — skipping`)
}

beforeAll(async () => {
  if (!mongoReachable) return
  await mongoose.connection.db!.dropDatabase()
})

beforeEach(async () => {
  if (!mongoReachable) return
  await Promise.all(
    ['workspaces', 'workspaceMemberships', 'organizationsettings'].map((c) =>
      mongoose.connection.db!.collection(c).deleteMany({}),
    ),
  )
})

afterAll(async () => {
  if (!mongoReachable) return
  await mongoose.connection.db!.dropDatabase()
  await mongoose.disconnect()
})

describe.skipIf(!mongoReachable)('a first-time company sign-in', () => {
  it('grants read access to exactly the workspaces the admin picked', async () => {
    const chosen = await createWorkspace({ orgId: ORG, name: 'Checkout' })
    const alsoChosen = await createWorkspace({ orgId: ORG, name: 'Marketing site' })
    const notChosen = await createWorkspace({ orgId: ORG, name: 'Payments' })
    await upsertSsoWorkspacesByOrgId(ORG, [chosen._id, alsoChosen._id])

    const result = await provisionSsoUser({ userId: USER, orgId: ORG })

    expect(result.grantedWorkspaceIds.sort()).toEqual([chosen._id, alsoChosen._id].sort())
    expect(await getDirectMembershipForUser(chosen._id, USER)).toBeTruthy()
    expect(await getDirectMembershipForUser(alsoChosen._id, USER)).toBeTruthy()
    // The unpicked one is the assertion that matters: over-granting is
    // the failure that leaks a sensitive workspace to a whole company.
    expect(await getDirectMembershipForUser(notChosen._id, USER)).toBeNull()
  })

  it('grants read-only, never a role that can change anything', async () => {
    const ws = await createWorkspace({ orgId: ORG, name: 'Checkout' })
    await upsertSsoWorkspacesByOrgId(ORG, [ws._id])

    await provisionSsoUser({ userId: USER, orgId: ORG })

    const membership = await getDirectMembershipForUser(ws._id, USER)
    expect(membership?.role).toBe('reviewer')
  })

  it('grants nothing when the admin picked nothing', async () => {
    await createWorkspace({ orgId: ORG, name: 'Checkout' })

    const result = await provisionSsoUser({ userId: USER, orgId: ORG })

    expect(result.grantedWorkspaceIds).toEqual([])
    // An empty choice is a choice: those people sign in with no access
    // until an admin grants some. It must not fall back to "everything".
    const rows = await mongoose.connection.db!.collection('workspaceMemberships').countDocuments({})
    expect(rows).toBe(0)
  })
})

describe.skipIf(!mongoReachable)('someone who already has access', () => {
  it('keeps the role they had, and is not demoted to reviewer', async () => {
    // The admin who set single sign-on up is the first person to hit
    // this path, and silently losing their access on their own first
    // company sign-in would be the worst possible first impression.
    const ws = await createWorkspace({ orgId: ORG, name: 'Checkout' })
    await grantMembership({
      workspaceId: ws._id,
      subjectType: 'user',
      subjectId: USER,
      role: 'admin',
      grantedBy: USER,
      grantedOrigin: 'direct',
    })
    await upsertSsoWorkspacesByOrgId(ORG, [ws._id])

    const result = await provisionSsoUser({ userId: USER, orgId: ORG })

    expect(result.grantedWorkspaceIds).toEqual([])
    const membership = await getDirectMembershipForUser(ws._id, USER)
    expect(membership?.role).toBe('admin')
  })

  it('is unchanged when they sign in again', async () => {
    const ws = await createWorkspace({ orgId: ORG, name: 'Checkout' })
    await upsertSsoWorkspacesByOrgId(ORG, [ws._id])

    await provisionSsoUser({ userId: USER, orgId: ORG })
    const second = await provisionSsoUser({ userId: USER, orgId: ORG })

    expect(second.grantedWorkspaceIds).toEqual([])
    const rows = await mongoose.connection
      .db!.collection('workspaceMemberships')
      .countDocuments({ subjectId: USER })
    expect(rows).toBe(1)
  })
})

describe.skipIf(!mongoReachable)('choices that no longer make sense', () => {
  it('skips a workspace that has since been deleted', async () => {
    const live = await createWorkspace({ orgId: ORG, name: 'Checkout' })
    const gone = await createWorkspace({ orgId: ORG, name: 'Old' })
    await upsertSsoWorkspacesByOrgId(ORG, [live._id, gone._id])
    await softDeleteWorkspace(gone._id)

    const result = await provisionSsoUser({ userId: USER, orgId: ORG })

    expect(result.grantedWorkspaceIds).toEqual([live._id])
    expect(result.skippedWorkspaceIds).toEqual([gone._id])
    expect(await getDirectMembershipForUser(gone._id, USER)).toBeNull()
  })

  it('never grants a workspace belonging to a different organization', async () => {
    // The route validates this on the way in, so reaching it needs a
    // hand-edited or corrupted settings document. It is still checked
    // here: a tenant boundary is worth holding at every layer that can.
    const theirs = await createWorkspace({ orgId: OTHER_ORG, name: 'Someone else' })
    await OrganizationSettings.findOneAndUpdate(
      { orgId: ORG },
      { $setOnInsert: { orgId: ORG }, $set: { ssoDefaultWorkspaceIds: [theirs._id] } },
      { upsert: true },
    )

    const result = await provisionSsoUser({ userId: USER, orgId: ORG })

    expect(result.grantedWorkspaceIds).toEqual([])
    expect(await getDirectMembershipForUser(theirs._id, USER)).toBeNull()
  })
})
