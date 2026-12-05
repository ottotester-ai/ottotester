/**
 * Sign-in sources for issue trackers that have no typed-in credentials.
 *
 * A tracker's description can name a source (`credentialSource`) instead of
 * listing credential fields. The source is asked for a sign-in on every
 * use, so nothing is stored or goes stale: a removed install is noticed on
 * the next call, and a reinstall is picked up the same way.
 *
 * Sub-module of `application/issueTracking`, beside `binding.ts`: kept out
 * of `index.ts` so the connection service stays free of any one supplier's
 * install lookup. A supplier's name appears here only as a source's key, a
 * value a descriptor names.
 */
import * as ciIntegrationsRepo from '@server/domain/ci/integrations/index.js'
import {
  getInstallation,
  isGitHubAppConfigured,
  mintInstallationToken,
} from '@server/infrastructure/github/index.js'
import { SignInUnavailableError } from '@server/infrastructure/issueTracking/inbound.js'
import { asGitHubHttpError } from '@server/infrastructure/issueTracking/githubInbound.js'

/** Credentials a source hands the adapter. Never stored. */
export type SourceCredentials = Record<string, string>

type CredentialSource = (workspaceId: string) => Promise<SourceCredentials>

/** The workspace's GitHub App install, as connected for CI: a short-lived
 * installation token, the account it is on, and its Issues permission. */
async function workspaceGitHubApp(workspaceId: string): Promise<SourceCredentials> {
  if (!isGitHubAppConfigured()) throw new SignInUnavailableError('not_installed')
  const integration = await ciIntegrationsRepo.findOneByWorkspaceAndProvider(workspaceId, 'github')
  const config = integration?.providerConfig as { installationId?: unknown; accountLogin?: unknown } | undefined
  const accountLogin = typeof config?.accountLogin === 'string' ? config.accountLogin : undefined
  if (typeof config?.installationId !== 'number') throw new SignInUnavailableError('not_installed', accountLogin)
  const installationId = config.installationId
  let install: Awaited<ReturnType<typeof getInstallation>>
  try {
    install = await getInstallation(installationId)
  } catch (err) {
    // The install was removed on GitHub but the CI record is still here.
    if ((err as { status?: number })?.status === 404) throw new SignInUnavailableError('not_installed', accountLogin)
    // A rate limit here is read like one on any other GitHub call.
    throw asGitHubHttpError(err, 'getInstallation')
  }
  let token: string
  try {
    token = await mintInstallationToken(installationId)
  } catch (err) {
    throw asGitHubHttpError(err, 'mintInstallationToken')
  }
  return {
    token,
    // Lets an adapter keep per-install caches apart: two workspaces never
    // share one install's view of a repository.
    installationId: String(installationId),
    account: install.account.login,
    issuesPermission: install.permissions.issues ?? 'none',
  }
}

/** The source key for the workspace's GitHub App install, as descriptors
 * name it. Exported for the install's own routes, which connect and
 * disconnect the trackers that sign in through it. */
export const WORKSPACE_GITHUB_APP_SOURCE = 'workspace-github-app'

const SOURCES: Record<string, CredentialSource> = {
  [WORKSPACE_GITHUB_APP_SOURCE]: workspaceGitHubApp,
}

/** Ask a source for a sign-in. Throws `SignInUnavailableError` when it has
 * nothing to sign in with, and a plain error for a source nobody knows. */
export async function credentialsFromSource(source: string, workspaceId: string): Promise<SourceCredentials> {
  const fn = SOURCES[source]
  if (!fn) throw new Error(`[issueTracking] unknown credential source: ${source}`)
  return fn(workspaceId)
}
