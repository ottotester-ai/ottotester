/**
 * Which of Google, GitHub and Microsoft sign-in this server offers, worked
 * out from its settings in one place.
 *
 * Two readers need the same answer. The sign-in setup (`betterAuth.ts`)
 * turns on a provider only when both its ID and its secret are set, so a
 * half-configured provider can't start in a broken state. The public
 * settings route tells the sign-in and sign-up pages which buttons to show.
 * If the two worked it out separately, a page could show a button the
 * server refuses, which is the failure this file exists to rule out.
 *
 * Its own file rather than an export of `betterAuth.ts`, so the public
 * settings route reads a list without loading the whole sign-in setup and
 * its database adapter.
 *
 * An installed copy never sets these: its Compose file passes them empty.
 */
import type { BetterAuthOptions } from 'better-auth'

export type SocialSignInProvider = 'google' | 'github' | 'microsoft'

/** In the order the sign-in page shows them. */
const PROVIDERS: readonly SocialSignInProvider[] = ['google', 'github', 'microsoft']

/** The provider settings to hand the sign-in setup: one entry for each
 * provider whose ID and secret are both set, none for the rest. */
export function socialProvidersFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): NonNullable<BetterAuthOptions['socialProviders']> {
  const socialProviders: NonNullable<BetterAuthOptions['socialProviders']> = {}
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) {
    socialProviders.google = {
      clientId: env.GOOGLE_CLIENT_ID,
      clientSecret: env.GOOGLE_CLIENT_SECRET,
    }
  }
  if (env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET) {
    socialProviders.github = {
      clientId: env.GITHUB_CLIENT_ID,
      clientSecret: env.GITHUB_CLIENT_SECRET,
    }
  }
  if (env.MICROSOFT_CLIENT_ID && env.MICROSOFT_CLIENT_SECRET) {
    socialProviders.microsoft = {
      clientId: env.MICROSOFT_CLIENT_ID,
      clientSecret: env.MICROSOFT_CLIENT_SECRET,
      // 'common' = any work/school OR personal Microsoft account.
      // Operator can override per-deploy: 'organizations' = Entra-only
      // (no @outlook.com / @hotmail.com), 'consumers' = personal-only,
      // or a specific tenant GUID to lock down to one customer org.
      // The OAuth App registered on the Entra side must match this
      // scope — a single-tenant App with `common` here will 4xx at
      // callback time.
      tenantId: env.MICROSOFT_TENANT_ID || 'common',
      // Microsoft's profile endpoint returns the user's avatar as a
      // base64-inlined string that can exceed HTTP header limits
      // mid-callback and silently fail the session-set step on users
      // with large photos. Strip the image; the user can still
      // authenticate and access the app — they just won't get a
      // Microsoft avatar in the UI (their Google/GitHub avatar still
      // works if they linked another provider). The header-limit
      // failure is well-documented in better-auth's Microsoft provider
      // docs and is the only known production-grade gotcha for this
      // provider.
      mapProfileToUser: (profile) => {
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { picture, image, ...rest } = profile as Record<string, unknown>
        return rest
      },
    }
  }
  return socialProviders
}

/** The providers this server turned on, in page order. Empty on an
 * installed copy. */
export function enabledSocialProviders(env: NodeJS.ProcessEnv = process.env): SocialSignInProvider[] {
  const configured = socialProvidersFromEnv(env)
  return PROVIDERS.filter((p) => p in configured)
}
