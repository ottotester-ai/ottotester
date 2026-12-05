/**
 * GitHub App configuration (ADR 0015).
 *
 * Reads the `GITHUB_APP_*` env vars for the GitHub App that posts
 * native Check Runs onto customers' pull requests. This is a
 * DIFFERENT GitHub entity from the `GITHUB_CLIENT_ID/SECRET` OAuth App
 * (which is "sign in with GitHub") — an OAuth App can't post Check
 * Runs and has no installation model.
 *
 * The integration is opt-in: an environment with the vars unset
 * simply doesn't offer GitHub as a provider. Callers on a path that
 * must degrade gracefully check `isGitHubAppConfigured()` first;
 * `getGitHubAppConfig()` throws when the config is incomplete.
 */

export interface GitHubAppConfig {
  /** Numeric App ID from the App's settings page. */
  appId: string
  /** App slug — `github.com/apps/<slug>` — used to build install URLs. */
  slug: string
  /** The App's private key as a PEM string, base64-DECODED and ready
   * to sign App JWTs with (Slice 2). Stored base64-encoded in env
   * because a raw multi-line PEM doesn't survive `.env` / HCL. */
  privateKey: string
  /** Webhook secret — GitHub HMAC-signs every webhook delivery with
   * it; the receiver verifies against the same value. */
  webhookSecret: string
}

/** True when all four `GITHUB_APP_*` vars are present. */
export function isGitHubAppConfigured(): boolean {
  return Boolean(
    process.env.GITHUB_APP_ID?.trim() &&
    process.env.GITHUB_APP_SLUG?.trim() &&
    process.env.GITHUB_APP_PRIVATE_KEY?.trim() &&
    process.env.GITHUB_APP_WEBHOOK_SECRET?.trim(),
  )
}

/** Resolve the GitHub App config, or throw if it's not fully set.
 * Guard graceful-degradation paths with `isGitHubAppConfigured()`. */
export function getGitHubAppConfig(): GitHubAppConfig {
  const appId = process.env.GITHUB_APP_ID?.trim()
  const slug = process.env.GITHUB_APP_SLUG?.trim()
  const privateKeyB64 = process.env.GITHUB_APP_PRIVATE_KEY?.trim()
  const webhookSecret = process.env.GITHUB_APP_WEBHOOK_SECRET?.trim()
  if (!appId || !slug || !privateKeyB64 || !webhookSecret) {
    throw new Error(
      '[github] GitHub App is not configured — set GITHUB_APP_ID, ' +
        'GITHUB_APP_SLUG, GITHUB_APP_PRIVATE_KEY, GITHUB_APP_WEBHOOK_SECRET',
    )
  }
  const privateKey = Buffer.from(privateKeyB64, 'base64').toString('utf8')
  return { appId, slug, privateKey, webhookSecret }
}

// ── The App's client settings: confirming an install is the person's ──
//
// GitHub's install redirect carries an `installation_id` the person can
// edit. GitHub's answer is to sign the person in through the App and check
// the install is in their own list. That takes the App's client ID and
// client secret, named like the other `GITHUB_APP_*` settings. They are
// NOT `GITHUB_CLIENT_ID/SECRET`, which belong to the separate OAuth App
// for signing in to OttoTester.
//
// Optional, so self-hosted installs keep working before their admins set
// them: unset, Connect GitHub refuses only an install another workspace
// has, and the server says so once at startup.

/** The App's client ID and secret, used for GitHub's sign-in step. */
export interface GitHubAppClientConfig {
  clientId: string
  clientSecret: string
}

/** The path GitHub sends the person back to after its sign-in step. The
 * App's "Callback URL" must be this, on the address people open
 * OttoTester at. */
export const GITHUB_APP_CALLBACK_PATH = '/api/integrations/github/authorized'

/** The client settings when both are set, else null. One without the
 * other counts as unset; the startup warning names which is missing. */
export function getGitHubAppClientConfig(): GitHubAppClientConfig | null {
  const clientId = process.env.GITHUB_APP_CLIENT_ID?.trim()
  const clientSecret = process.env.GITHUB_APP_CLIENT_SECRET?.trim()
  return clientId && clientSecret ? { clientId, clientSecret } : null
}

/** The startup warning when the GitHub App is set up but its client
 * settings are not, so installs can't be confirmed as the person's.
 * Null when there is nothing to say: no GitHub App (GitHub is simply not
 * offered), or both settings set. */
export function githubInstallCheckWarning(env: NodeJS.ProcessEnv = process.env): string | null {
  const appSet = Boolean(
    env.GITHUB_APP_ID?.trim() &&
    env.GITHUB_APP_SLUG?.trim() &&
    env.GITHUB_APP_PRIVATE_KEY?.trim() &&
    env.GITHUB_APP_WEBHOOK_SECRET?.trim(),
  )
  if (!appSet) return null
  const missing = ['GITHUB_APP_CLIENT_ID', 'GITHUB_APP_CLIENT_SECRET'].filter((name) => !env[name]?.trim())
  if (missing.length === 0) return null
  return (
    `[github] ${missing.join(' and ')} ${missing.length === 1 ? 'is' : 'are'} not set, so Connect GitHub ` +
    "can't confirm a GitHub install belongs to the person connecting it. It refuses only an install " +
    'another workspace already has. Set GITHUB_APP_CLIENT_ID and GITHUB_APP_CLIENT_SECRET from the ' +
    `GitHub App's settings, and set the App's Callback URL to <FRONTEND_URL>${GITHUB_APP_CALLBACK_PATH}.`
  )
}

/** Where GitHub's sign-in step starts: the person signs in through the
 * App, and GitHub sends them to `redirectUri` with a code and `state`. */
export function buildAuthorizeUrl(clientId: string, redirectUri: string, state: string): string {
  const url = new URL('https://github.com/login/oauth/authorize')
  url.searchParams.set('client_id', clientId)
  url.searchParams.set('redirect_uri', redirectUri)
  url.searchParams.set('state', state)
  return url.toString()
}

/** Build the URL that starts the App-installation flow. `state` is an
 * opaque token (see `installState.ts`) GitHub echoes back to our
 * setup callback verbatim after the user installs.
 *
 * When `installationId` is supplied (the re-authorize path, slice 3),
 * GitHub skips the install-picker and takes the operator directly to
 * the configure-repos page for THAT specific installation. Without
 * `installationId` the user lands on the picker (fresh install path).
 *
 * Both paths share the same `/installations/new` endpoint — the
 * `installation_id` param is what GitHub uses to distinguish "add
 * more repos to an existing install" from "fresh install." */
export function buildInstallUrl(
  slug: string,
  state: string,
  installationId?: number,
): string {
  const url = new URL(`https://github.com/apps/${slug}/installations/new`)
  url.searchParams.set('state', state)
  if (installationId !== undefined) {
    url.searchParams.set('installation_id', String(installationId))
  }
  return url.toString()
}
