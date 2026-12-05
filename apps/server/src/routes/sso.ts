/**
 * GET /api/sso/lookup — public, unauthenticated.
 *
 * Answers one question for the sign-in screen: does this email address
 * belong to a customer who has connected their own company sign-in? If
 * so, the screen offers a button carrying that company's name instead
 * of leaving the person to guess.
 *
 * **Why it is public.** It has to run before anyone is signed in. That
 * is the whole point: the person cannot tell us who they are yet.
 *
 * **What it discloses, and why that was accepted.** A caller can learn
 * that a given email domain uses OttoTester, and the organization's
 * display name. That is real, and it is the same disclosure every
 * enterprise sign-in screen makes, for the same reason: an unlabeled
 * "sign in with your organization" button does not get clicked. The
 * alternative considered, and rejected, was returning a bare boolean
 * with generic copy.
 *
 * The response carries nothing else. In particular it never carries the
 * issuer URL, the application id, or any part of the connection's
 * configuration.
 *
 * **Why it reads the collection directly.** The connection row is owned
 * by the Better Auth SSO plugin, which offers no unauthenticated read.
 * `betterAuth.ts`'s session hook reads a plugin-owned collection the
 * same way for the same reason.
 *
 * **Why the matching rule is not written here.** The plugin decides
 * which connection a sign-in attempt resolves to. If this route
 * matched differently, the screen would offer a button that then failed,
 * or stay silent when sign-in would have worked. So the rule is copied
 * from the plugin deliberately and pinned by a test: lowercase, trim,
 * a connection's `domain` may be a comma-separated list, and an address
 * matches an entry exactly or as a subdomain of it.
 */
import { Router } from 'express'
import mongoose from 'mongoose'

const router = Router()

/** The plugin's `domainMatches` rule, reproduced. Kept as one small
 * function so the pinning test has a single thing to compare. */
export function domainMatchesConnection(emailDomain: string, connectionDomains: string): boolean {
  const search = emailDomain.trim().toLowerCase()
  if (!search) return false
  const entries = connectionDomains
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
  return entries.some((domain) => search === domain || search.endsWith(`.${domain}`))
}

/** Every domain a connection could be registered under that would still
 * match this address: the domain itself, then each parent. `eu.acme.com`
 * yields `eu.acme.com` and `acme.com`.
 *
 * The single-label tail (`com`) is deliberately excluded. Nobody can
 * legitimately register a connection for a whole public suffix, and
 * including it would let one query match every `.com` connection there
 * is.
 *
 * This is what turns the lookup into an indexed read for the ordinary
 * case instead of a scan over every connection in the system. */
export function domainCandidates(emailDomain: string): string[] {
  const labels = emailDomain.split('.').filter(Boolean)
  const out: string[] = []
  for (let i = 0; i + 1 < labels.length; i++) {
    out.push(labels.slice(i).join('.'))
  }
  return out
}

/** Pull the domain out of an email address, or null when the input is
 * not one. Deliberately strict: the sign-in form accepts free text, and
 * a value with a slash or a colon in it is a URL someone pasted, not a
 * domain we should be matching connections against. */
export function emailDomain(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const parts = raw.trim().toLowerCase().split('@')
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null
  const domain = parts[1]!
  if (domain.includes('/') || domain.includes('\\') || domain.includes(':')) return null
  return domain
}

interface SsoLookupResponse {
  ssoEnabled: boolean
  organizationName?: string
  providerId?: string
}

router.get('/lookup', async (req, res) => {
  // Never cached: a customer connecting or removing single sign-on must
  // change this screen immediately, and the response is keyed on an
  // email address, which has no business sitting in a shared cache.
  res.setHeader('Cache-Control', 'no-store')

  const notFound: SsoLookupResponse = { ssoEnabled: false }
  try {
    const domain = emailDomain(req.query.email)
    if (!domain) {
      res.json(notFound)
      return
    }

    const db = mongoose.connection.db
    if (!db) {
      res.json(notFound)
      return
    }

    const candidates = domainCandidates(domain)
    if (candidates.length === 0) {
      res.json(notFound)
      return
    }

    // Only confirmed domains are offered. An unconfirmed connection
    // cannot sign anyone in (the plugin refuses it), so advertising one
    // would produce a button that dead-ends.
    //
    // Narrowed by candidate domain rather than loading every connection
    // and filtering in memory. This endpoint is public and
    // unauthenticated, so an unbounded read per request is a lever
    // someone else gets to pull. The `$in` covers a connection
    // registered for one domain — the overwhelmingly common shape, and
    // an indexed equality match. The regex arm covers the comma-
    // separated multi-domain form the plugin also accepts, anchored on
    // the separators so `notacme.com` cannot match `acme.com`.
    const escaped = candidates.map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    const rows = await db
      .collection('ssoproviders')
      .find(
        {
          domainVerified: true,
          $or: [
            { domain: { $in: candidates } },
            { domain: { $regex: `(^|,)\\s*(${escaped.join('|')})\\s*(,|$)`, $options: 'i' } },
          ],
        },
        { projection: { providerId: 1, domain: 1, organizationId: 1 }, limit: 20 },
      )
      .toArray()

    // The predicate still runs on what came back. The query narrows;
    // this is what decides, so the answer stays identical to the rule
    // the plugin applies at sign-in.
    const match = rows.find(
      (row) => typeof row.domain === 'string' && domainMatchesConnection(domain, row.domain),
    )
    if (!match || !match.organizationId) {
      res.json(notFound)
      return
    }

    const org = await db
      .collection('organizations')
      .findOne({ _id: match.organizationId as never }, { projection: { name: 1 } })

    res.json({
      ssoEnabled: true,
      organizationName: typeof org?.name === 'string' ? org.name : undefined,
      providerId: typeof match.providerId === 'string' ? match.providerId : undefined,
    } satisfies SsoLookupResponse)
  } catch (err) {
    // A failure here must not block sign-in. The screen falls back to
    // email and password, which is what it shows today anyway.
    console.warn(
      `[sso] lookup failed: ${err instanceof Error ? err.message : String(err)}`,
    )
    res.json(notFound)
  }
})

export default router
