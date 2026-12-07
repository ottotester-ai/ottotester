/**
 * addressPolicy — which addresses a pasted reference-doc link, or the
 * app scan, may reach.
 *
 * Lives in the link-fetch module because that module owns connecting to
 * an address a customer typed; nothing else does. It is pure: no
 * database, no network. The link routes build a policy from the saved
 * Runtime Config card, then `.env`, then the built-in default, and pass
 * it in, so this layer never reads app settings itself.
 *
 * A link is checked in this order, for the link's own address and for
 * every address its name points to, at every redirect:
 *
 *   1. A cloud-metadata, unspecified, multicast or broadcast address is
 *      refused under every setting. On a cloud server the metadata
 *      addresses hand out the server's own credentials.
 *   2. A Never read match, by name or address range, is refused.
 *   3. An address in one of the other ranges blocked by default
 *      (loopback, link-local, shared carrier space, protocol,
 *      benchmarking and reserved space) is read only when an address
 *      range on Always allow covers it. A name on Always allow is not
 *      enough, so a name pointed at `127.0.0.1` can't open loopback.
 *   4. An Always allow match, by name or address range, is read.
 *   5. A private address (`10/8`, `172.16/12`, `192.168/16`, `fc00::/7`)
 *      is read only when the install allows its internal network.
 *   6. Anything else is a public site and is read.
 *
 * The app scan uses a fixed policy, `APP_UNDER_TEST_POLICY`, that stops
 * after the first half of step 1: only the cloud-metadata addresses are
 * refused. The app under test lives on this machine or an internal
 * address as often as not, so loopback, `0.0.0.0` and private ranges
 * stay open for it.
 *
 * Address classes are held in `net.BlockList`s, which also check an
 * IPv4 address written inside IPv6 (`::ffff:a9fe:a9fe`) against the IPv4
 * ranges. Matching address text instead is how that form once slipped
 * past this check.
 */
import { BlockList, isIP } from 'node:net'

/** Whether links may reach the install's internal network. */
export type InternalAddresses = 'blocked' | 'allowed'

export interface AddressPolicyInput {
  internalAddresses: InternalAddresses
  /** Sites to read even when they are inside the network. */
  alwaysAllow: readonly string[]
  /** Sites never to read, public or internal. */
  neverRead: readonly string[]
  /** TEST SEAM ONLY. Host names exempt from every rule, so a test can
   * point the fetcher at a loopback server. Production callers never
   * pass it. A redirect to a host not listed here is still checked. */
  hostsExemptForTests?: readonly string[]
}

/** One parsed Always allow / Never read list. */
interface CompiledSiteList {
  names: RegExp[]
  ranges: BlockList
}

export interface AddressPolicy {
  readonly internalAddresses: InternalAddresses
  readonly alwaysAllow: CompiledSiteList
  readonly neverRead: CompiledSiteList
  readonly hostsExemptForTests: readonly string[]
  /** Set only on `APP_UNDER_TEST_POLICY`: refuse the cloud metadata
   * addresses and nothing else. */
  readonly appUnderTest?: true
}

// ── Address classes ────────────────────────────────────────────────────

/** The cloud metadata addresses. On a cloud server each hands out the
 * server's own credentials. Listed once, here, because two things refuse
 * them: every address policy below, and the network fence around a team's
 * test code (`infrastructure/playwright/testUser.ts`). */
export const CLOUD_METADATA_ADDRESS_LIST: readonly { address: string; family: 'ipv4' | 'ipv6' }[] = [
  { address: '169.254.169.254', family: 'ipv4' }, // AWS, GCP, Azure metadata
  { address: '169.254.170.2', family: 'ipv4' }, // AWS container credentials
  { address: '100.100.100.200', family: 'ipv4' }, // Alibaba Cloud metadata
  { address: 'fd00:ec2::254', family: 'ipv6' }, // AWS metadata over IPv6
  // The same three IPv4 addresses in the deprecated IPv4-compatible IPv6
  // spelling (`::169.254.169.254`). `BlockList` matches the `::ffff:`
  // spelling against the IPv4 entries above, but not this one. The link
  // policies refuse the whole `::/96` range below anyway; the app-under-
  // test policy stops after this list, so the spellings are named here.
  { address: '::a9fe:a9fe', family: 'ipv6' }, // 169.254.169.254
  { address: '::a9fe:aa02', family: 'ipv6' }, // 169.254.170.2
  { address: '::6464:64c8', family: 'ipv6' }, // 100.100.100.200
]

/** Step 1, first half: the cloud metadata addresses above. Refused by
 * every policy, the app-under-test policy included. */
const CLOUD_METADATA_ADDRESSES: BlockList = (() => {
  const list = new BlockList()
  for (const { address, family } of CLOUD_METADATA_ADDRESS_LIST) list.addAddress(address, family)
  return list
})()

/** Step 1, second half: refused under every link setting and list. */
const NEVER_READ_ADDRESSES: BlockList = (() => {
  const list = new BlockList()
  list.addSubnet('0.0.0.0', 8, 'ipv4') // unspecified / "this host"
  list.addSubnet('224.0.0.0', 4, 'ipv4') // multicast
  list.addAddress('255.255.255.255', 'ipv4') // broadcast
  list.addAddress('::', 'ipv6') // unspecified
  list.addSubnet('ff00::', 8, 'ipv6') // multicast
  return list
})()

/** Step 3: blocked unless an address range on Always allow covers it. */
const RESERVED_ADDRESSES: BlockList = (() => {
  const list = new BlockList()
  list.addSubnet('127.0.0.0', 8, 'ipv4') // loopback
  list.addSubnet('169.254.0.0', 16, 'ipv4') // link-local
  list.addSubnet('100.64.0.0', 10, 'ipv4') // shared carrier space (CGNAT)
  list.addSubnet('192.0.0.0', 24, 'ipv4') // IETF protocol assignments
  list.addSubnet('198.18.0.0', 15, 'ipv4') // benchmarking
  list.addSubnet('240.0.0.0', 4, 'ipv4') // reserved
  // The deprecated IPv4-compatible form (`::7f00:1`), and `::1` inside it.
  list.addSubnet('::', 96, 'ipv6')
  list.addSubnet('fe80::', 10, 'ipv6') // link-local
  return list
})()

/** Step 5: the install's internal network. */
const PRIVATE_ADDRESSES: BlockList = (() => {
  const list = new BlockList()
  list.addSubnet('10.0.0.0', 8, 'ipv4')
  list.addSubnet('172.16.0.0', 12, 'ipv4')
  list.addSubnet('192.168.0.0', 16, 'ipv4')
  list.addSubnet('fc00::', 7, 'ipv6') // unique-local
  return list
})()

/** Loopback, for `isOwnNetworkAddress`. The link policies keep loopback
 * in `RESERVED_ADDRESSES`, beside ranges that aren't "this machine". */
const LOOPBACK_ADDRESSES: BlockList = (() => {
  const list = new BlockList()
  list.addSubnet('127.0.0.0', 8, 'ipv4')
  list.addAddress('::1', 'ipv6')
  return list
})()

function inList(list: BlockList, ip: string): boolean {
  const family = isIP(ip)
  if (family === 4) return list.check(ip, 'ipv4')
  if (family === 6) return list.check(ip, 'ipv6')
  return false
}

// ── Site patterns ──────────────────────────────────────────────────────

/** A name: labels of letters, digits and hyphens, where `*` may stand
 * for any part of a label, and a leading `*.` for any number of labels. */
const NAME_PATTERN = /^(\*\.)?[a-z0-9*-]+(\.[a-z0-9*-]+)*$/

type ParsedSite =
  | { kind: 'name'; matcher: RegExp }
  | { kind: 'range'; address: string; prefix: number; family: 'ipv4' | 'ipv6' }

/** Parse one list line, or return `null` when it is none of: a host
 * name, a name with `*` in it, an address, or an address range. */
function parseSite(raw: string): ParsedSite | null {
  const line = raw.trim().toLowerCase()
  if (!line) return null
  if (line.includes('/')) {
    const [address = '', prefixText = '', ...extra] = line.split('/')
    if (extra.length > 0 || !/^\d{1,3}$/.test(prefixText)) return null
    const family = isIP(address)
    const prefix = Number(prefixText)
    if (family === 4 && prefix <= 32) return { kind: 'range', address, prefix, family: 'ipv4' }
    if (family === 6 && prefix <= 128) return { kind: 'range', address, prefix, family: 'ipv6' }
    return null
  }
  const family = isIP(line)
  if (family === 4) return { kind: 'range', address: line, prefix: 32, family: 'ipv4' }
  if (family === 6) return { kind: 'range', address: line, prefix: 128, family: 'ipv6' }
  if (line.length > 253 || !NAME_PATTERN.test(line)) return null
  return { kind: 'name', matcher: nameMatcher(line) }
}

/** `docs-*.corp.local` → `^docs-[a-z0-9-]*\.corp\.local$`; a leading
 * `*.` matches one or more whole labels. Labels hold only `[a-z0-9-]`
 * after `NAME_PATTERN`, so no other character needs escaping. */
function nameMatcher(pattern: string): RegExp {
  const anyLabels = pattern.startsWith('*.')
  const rest = anyLabels ? pattern.slice(2) : pattern
  const body = rest
    .split('.')
    .map(label => label.split('*').join('[a-z0-9-]*'))
    .join('\\.')
  return new RegExp(`^${anyLabels ? '(?:[a-z0-9-]+\\.)+' : ''}${body}$`)
}

/** The first line of a list that isn't a site, ready to show an admin:
 * its line number, the line cut to 60 characters with any
 * `name:password@` removed (a pasted link may carry one), and, when the
 * line was a web address, the host name it should have been. */
export interface SiteListProblem {
  line: number
  shown: string
  suggestedName?: string
}

/** Check a list as typed on the Runtime Config card. Blank lines are
 * dropped and names lowercased. Returns the cleaned list, or the first
 * problem. */
export function checkSiteList(
  lines: readonly string[],
): { ok: true; sites: string[] } | { ok: false; problem: SiteListProblem } {
  const sites: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? ''
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (!parseSite(trimmed)) {
      return { ok: false, problem: describeProblem(i + 1, trimmed) }
    }
    sites.push(trimmed.toLowerCase())
  }
  return { ok: true, sites }
}

function describeProblem(line: number, text: string): SiteListProblem {
  const withoutCredentials = text
    .replace(/\/\/[^/@\s]*@/, '//')
    .replace(/^[^/@\s:]*:[^/@\s]*@/, '')
  const shown = withoutCredentials.length > 60
    ? `${withoutCredentials.slice(0, 59)}…`
    : withoutCredentials
  let suggestedName: string | undefined
  try {
    const host = new URL(text).hostname
    if (host && NAME_PATTERN.test(host)) suggestedName = host
  } catch {
    // Not a web address — no name to suggest.
  }
  return { line, shown, suggestedName }
}

/** A stored list line no longer parses. Only a hand edit of the
 * database can produce one, since Save checks every line; the policy
 * refuses to build rather than quietly drop it, because a dropped
 * Never read line would open a site the admin blocked. */
export class InvalidSiteListError extends Error {
  constructor(list: 'alwaysAllow' | 'neverRead', line: number) {
    super(`The saved ${list} list has an entry that isn't a site (line ${line}).`)
    this.name = 'InvalidSiteListError'
  }
}

function compileSiteList(
  lines: readonly string[],
  which: 'alwaysAllow' | 'neverRead',
): CompiledSiteList {
  const names: RegExp[] = []
  const ranges = new BlockList()
  lines.forEach((line, i) => {
    if (!line.trim()) return
    const site = parseSite(line)
    if (!site) throw new InvalidSiteListError(which, i + 1)
    if (site.kind === 'name') names.push(site.matcher)
    else ranges.addSubnet(site.address, site.prefix, site.family)
  })
  return { names, ranges }
}

function matchesSite(list: CompiledSiteList, hostname: string, ip: string | null): boolean {
  // `docs.example.com.` (with the DNS root dot) reaches the same host as
  // `docs.example.com`, and both the URL parser and the DNS lookup keep
  // the dot. Dropping it here keeps a dotted link from slipping past a
  // Never read name, for the link, its DNS answers and every redirect.
  const name = hostname.toLowerCase().replace(/\.$/, '')
  if (name && !isIP(name) && list.names.some(re => re.test(name))) return true
  return ip !== null && inList(list.ranges, ip)
}

// ── Policy ─────────────────────────────────────────────────────────────

/** Compile a policy. Throws `InvalidSiteListError` for a stored line
 * that isn't a site. */
export function buildAddressPolicy(input: AddressPolicyInput): AddressPolicy {
  return {
    internalAddresses: input.internalAddresses,
    alwaysAllow: compileSiteList(input.alwaysAllow, 'alwaysAllow'),
    neverRead: compileSiteList(input.neverRead, 'neverRead'),
    hostsExemptForTests: input.hostsExemptForTests ?? [],
  }
}

/** Today's behavior with nothing set: internal network blocked, no
 * lists. What a caller gets when it passes no policy. */
export const DEFAULT_ADDRESS_POLICY: AddressPolicy = buildAddressPolicy({
  internalAddresses: 'blocked',
  alwaysAllow: [],
  neverRead: [],
})

/** The rule for reaching the app under test: refuse the four cloud
 * metadata addresses, in every written form and behind any name, and
 * nothing else. The app usually lives on this machine, a private
 * address, a container name or `0.0.0.0`, and all of those must work,
 * so loopback and the never-read ranges stay open here. Used by the app
 * scan. Not configurable: no setting may open a metadata address, and
 * the link settings above are about reference-doc links, not the app. */
export const APP_UNDER_TEST_POLICY: AddressPolicy = {
  ...buildAddressPolicy({ internalAddresses: 'allowed', alwaysAllow: [], neverRead: [] }),
  appUnderTest: true,
}

/** Whether a link to `hostname` is refused before any address is
 * known: a Never read name match. Lets a blocked name fail before DNS. */
export function isNameRefused(hostname: string, policy: AddressPolicy): boolean {
  if (policy.hostsExemptForTests.includes(hostname)) return false
  return matchesSite(policy.neverRead, hostname, null)
}

/** Whether `ip` is on the install's own network: this machine (loopback)
 * or a private range (`10/8`, `172.16/12`, `192.168/16`, `fc00::/7`), in
 * any spelling, IPv4 inside IPv6 included. The test mailbox uses it to
 * decide where signing in without encryption is allowed: a mail server
 * here never crosses the internet. */
export function isOwnNetworkAddress(ip: string): boolean {
  const bare = ip.split('%')[0] ?? ip
  return inList(LOOPBACK_ADDRESSES, bare) || inList(PRIVATE_ADDRESSES, bare)
}

/** Whether a connection to `ip`, reached through `hostname` (the link's
 * host name, or the address itself for a link written as an address),
 * is allowed. The order is the one in this module's header. */
export function isAddressAllowed(hostname: string, ip: string, policy: AddressPolicy): boolean {
  if (policy.hostsExemptForTests.includes(hostname)) return true
  const bare = ip.split('%')[0] ?? ip
  if (!isIP(bare)) return false
  if (inList(CLOUD_METADATA_ADDRESSES, bare)) return false
  if (policy.appUnderTest) return true
  if (inList(NEVER_READ_ADDRESSES, bare)) return false
  if (matchesSite(policy.neverRead, hostname, bare)) return false
  if (inList(RESERVED_ADDRESSES, bare)) return inList(policy.alwaysAllow.ranges, bare)
  if (matchesSite(policy.alwaysAllow, hostname, bare)) return true
  if (inList(PRIVATE_ADDRESSES, bare)) return policy.internalAddresses === 'allowed'
  return true
}
