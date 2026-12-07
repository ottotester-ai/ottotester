/**
 * The address a request came from, as the sign-in rate limit and the
 * session list see it.
 *
 * `TRUSTED_PROXIES` names the proxies in front of this server, as
 * addresses or ranges. Blank, the default, trusts none: the address is
 * the connection's own, and no header a caller sends changes it. Set, the
 * server reads `X-Forwarded-For` from the right and skips the trusted
 * proxies, so the address is the last one a trusted proxy saw. That is
 * Express's own `trust proxy` (`req.ip`).
 *
 * The auth library finds the address only from a request header. So the
 * auth routes are handed `req.ip` in a header of our own
 * (`CLIENT_ADDRESS_HEADER`), with any copy the caller sent removed first,
 * and the library is told to read only that header (`betterAuth.ts`).
 *
 * In `infrastructure/web/` beside the server's other listening concerns
 * (`testRuntimePort.ts`, `webPages.ts`).
 */
import type { Request, Response, NextFunction } from 'express'
import { isIP } from 'node:net'

/** The header the auth routes read the caller's address from. Set here
 * on every auth request; a caller's own copy never reaches the library. */
export const CLIENT_ADDRESS_HEADER = 'x-ottotester-client-address'

/** Named ranges Express understands, for proxies on the same machine or
 * the same private network. */
const NAMED_RANGES = new Set(['loopback', 'linklocal', 'uniquelocal'])

/** Thrown at startup for a `TRUSTED_PROXIES` value that isn't a list of
 * addresses or ranges. The server does not start. */
export class TrustedProxiesInvalid extends Error {
  constructor(entry: string) {
    super(
      `TRUSTED_PROXIES has "${entry.slice(0, 60)}", which is not an address, a range such as 10.0.0.0/8, ` +
        `or one of loopback, linklocal, uniquelocal. Fix it or leave it blank, then start the server again.`,
    )
    this.name = 'TrustedProxiesInvalid'
  }
}

/** One entry: an address, an address/prefix range, or a named range. */
function validEntry(entry: string): boolean {
  if (NAMED_RANGES.has(entry)) return true
  const [address, prefix, extra] = entry.split('/')
  if (extra !== undefined || !address) return false
  const family = isIP(address)
  if (family === 0) return false
  if (prefix === undefined) return true
  if (!/^\d{1,3}$/.test(prefix)) return false
  return Number(prefix) <= (family === 4 ? 32 : 128)
}

/** The trusted proxies from `TRUSTED_PROXIES`, split on commas or
 * spaces. Empty when blank. Throws `TrustedProxiesInvalid` for an entry
 * that isn't an address or a range, rather than trust something else. */
export function trustedProxies(env: NodeJS.ProcessEnv = process.env): string[] {
  const entries = (env.TRUSTED_PROXIES ?? '').split(/[\s,]+/).map((e) => e.trim()).filter(Boolean)
  for (const entry of entries) {
    if (!validEntry(entry)) throw new TrustedProxiesInvalid(entry)
  }
  return entries
}

/** The value for Express's `trust proxy`: the list, or `false` to trust
 * no proxy and use the connection's own address. */
export function trustProxySetting(env: NodeJS.ProcessEnv = process.env): string[] | false {
  const list = trustedProxies(env)
  return list.length > 0 ? list : false
}

/** Hand the auth routes the caller's address (`req.ip`) in
 * `CLIENT_ADDRESS_HEADER`, replacing any copy the caller sent. */
export function passClientAddress(req: Request, _res: Response, next: NextFunction): void {
  const address = req.ip ?? req.socket.remoteAddress
  // Setting it replaces the caller's copy. With no address (a closed
  // socket), the caller's copy is removed and the library finds none.
  if (address) req.headers[CLIENT_ADDRESS_HEADER] = address
  else delete req.headers[CLIENT_ADDRESS_HEADER]
  next()
}
