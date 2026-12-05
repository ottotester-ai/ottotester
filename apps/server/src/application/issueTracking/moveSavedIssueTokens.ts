/**
 * Startup step: move the GitHub token and repo each app saved for opening
 * failed-test issues onto the workspace's GitHub Issues connection, so no
 * app holds a token of its own.
 *
 * Lives in `application/issueTracking/`, not `db/migrations/`, because it
 * makes the connection through the same `connect` service the Workspace
 * Settings card uses, with its checks, and that service is application
 * code. Reads and writes go through the application repository.
 *
 * Rules, per workspace:
 *   - An existing GitHub Issues connection is kept as it is.
 *   - With none, the oldest app's token (creation time, then id) that
 *     GitHub accepts becomes a token connection. A token GitHub rejects is
 *     logged, that app is left as it was, and the next oldest is tried.
 *   - A temporary failure (rate limit, GitHub unreachable) defers that
 *     workspace to the next start, and no app in it changes. While choosing
 *     the token it also means no connection is made, so an outage can't
 *     pick which token the workspace keeps. A connection already made from
 *     the oldest accepted token stays: that choice is already right, and
 *     the next start finds it and finishes.
 *   - Each app's saved repo name becomes its id through the connection,
 *     for every app, before any app is written. An app gets the id, and
 *     loses its saved token and repo, in one write. One whose repo the
 *     connection can't see is logged and left as it was. One that already
 *     has a pick keeps it and only loses its saved token.
 *
 * Idempotent: a moved app has no saved token, so a rerun skips it, and
 * apps left as they were are tried again. Logs name apps by id, never
 * tokens.
 */
import * as applicationRepo from '@server/domain/applications/applicationRepository.js'
import type { AppWithSavedIssueToken } from '@server/domain/applications/applicationRepository.js'
import { connect, resolveWorkspaceConnection } from './index.js'
import { repositoryIdByName } from '@server/infrastructure/issueTracking/github.js'

type Log = (level: 'info' | 'warn', msg: string) => void

export interface MoveSavedIssueTokensResult {
  appsMoved: number
  appsLeft: number
  workspacesDeferred: number
}

/** A failure that should leave the rest of a workspace to the next start. */
class DeferWorkspace extends Error {}

/** Rejections that say the token itself is no good, as opposed to GitHub
 * being briefly out of reach. */
const TOKEN_REJECTED = new Set(['invalid_credentials', 'missing_permission'])

export async function moveSavedIssueTokens(log: Log = () => {}): Promise<MoveSavedIssueTokensResult> {
  const result: MoveSavedIssueTokensResult = { appsMoved: 0, appsLeft: 0, workspacesDeferred: 0 }
  const apps = await applicationRepo.listAppsWithSavedIssueToken()
  const byWorkspace = new Map<string, AppWithSavedIssueToken[]>()
  for (const app of apps) {
    const list = byWorkspace.get(app.workspaceId) ?? []
    list.push(app)
    byWorkspace.set(app.workspaceId, list)
  }

  for (const [workspaceId, wsApps] of byWorkspace) {
    try {
      await moveWorkspace(workspaceId, wsApps, log, result)
    } catch (err) {
      result.workspacesDeferred++
      const why = err instanceof DeferWorkspace ? err.message : 'signing in to GitHub failed'
      log('warn', `workspace ${workspaceId}: ${why}; trying again at the next start`)
    }
  }
  if (apps.length > 0) {
    log('info', `moved ${result.appsMoved} app(s) onto their workspace's GitHub Issues connection; ${result.appsLeft} left as they were`)
  }
  return result
}

async function moveWorkspace(
  workspaceId: string,
  apps: AppWithSavedIssueToken[],
  log: Log,
  result: MoveSavedIssueTokensResult,
): Promise<void> {
  const rejected = new Set<string>()
  let tokenKept: string | undefined
  let conn = await resolveWorkspaceConnection(workspaceId, 'github')

  if (!conn) {
    for (const app of apps) {
      const outcome = await connect(workspaceId, 'github', { token: app.issueTracking.token }, 'token')
      if (outcome.status === 'created') {
        tokenKept = app.issueTracking.token
        log('info', `workspace ${workspaceId}: made a GitHub Issues connection from app ${app._id}'s token`)
        break
      }
      if (outcome.status === 'exists') break
      if (outcome.status === 'invalid' && TOKEN_REJECTED.has(outcome.validation.reason)) {
        rejected.add(app._id)
        log('warn', `app ${app._id}: GitHub rejected its saved token; left as it was`)
        continue
      }
      throw new DeferWorkspace(outcome.status === 'invalid' ? 'GitHub could not check a token' : 'the connection could not be made')
    }
    conn = await resolveWorkspaceConnection(workspaceId, 'github')
    if (!conn) {
      result.appsLeft += apps.length
      log('warn', `workspace ${workspaceId}: no saved token was accepted, so no connection was made`)
      return
    }
  }

  const token = conn.credentials.token
  if (!token) throw new DeferWorkspace('the GitHub Issues connection has nothing to sign in with')

  // Look every repository up before writing anything, so a rate limit or
  // an outage part way leaves every app in this workspace as it was.
  const plan: Array<{ app: AppWithSavedIssueToken; repoId?: string }> = []
  for (const app of apps) {
    if (rejected.has(app._id)) {
      result.appsLeft++
      continue
    }
    // Already picked, None (null) included: keep the choice.
    if (app.failedTestRepositoryId !== undefined) {
      plan.push({ app })
      continue
    }
    const repoId = await repositoryIdByName(app.issueTracking.repo, token)
    if (!repoId) {
      result.appsLeft++
      log('warn', `app ${app._id}: the workspace's GitHub Issues connection can't see its repository; left as it was`)
      continue
    }
    plan.push({ app, repoId })
  }

  for (const { app, repoId } of plan) {
    if (await applicationRepo.moveSavedIssueToken(app._id, repoId)) result.appsMoved++
    if (repoId && app.issueTracking.token !== tokenKept) {
      log('info', `app ${app._id}: now opens issues through the workspace connection; its own saved token was not kept`)
    }
  }
}
