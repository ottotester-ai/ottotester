/**
 * The settings that say whether we ask OttoCloud anything, and where.
 *
 * **Environment only, on purpose.** Reading an organization's own account
 * pair needs `domain/orgs/settings/`, and `infrastructure/` does not import
 * `domain/`. So this file knows the install-level answer and nothing else,
 * and `application/entitlement/accountResolver.ts` is what decides between
 * an organization's pair and this one. An earlier plan put the whole
 * resolution here; that would have inverted the layering, and the split is
 * the correction.
 *
 * **Why the names look like this.** `PLAN_ENTITLEMENT_SOURCE` and `ACCOUNT_SCOPE`
 * are generic, and the supplier or the shape is the VALUE. That is rule 3 in
 * CLAUDE.md, and it is why there is no `OTTOCLOUD_ENABLED` here: switching
 * to a different account service should cost a setting, not a rename.
 */
import { SafeUrlSchema } from '@better-auth/core/utils/redirect-uri'
import { accountServiceOAuthClient } from '../auth/accountServiceOAuth.js'

/** Who answers the entitlement questions. `local` is today's billing code
 * and the default, so an install that sets nothing is unchanged. */
export type EntitlementSource = 'local' | 'remote'

/** Where an account pair lives on this install. */
export type AccountScope = 'install' | 'organization'

/** What the account service needs from a caller: the credential alone.
 * The service works out which account it belongs to, the way an inference
 * provider does from an API key. ADR 0033 still keeps the account's public
 * id apart from its rotating credential, but the id lives in the account
 * service; this install never stores or sends it. */
export interface AccountKey {
  credential: string
}

function read(name: string): string {
  return (process.env[name] ?? '').trim()
}

/** Where each organization's plan and limits come from: `local` or
 * `remote`. */
export const PLAN_SOURCE_SETTING = 'PLAN_ENTITLEMENT_SOURCE'

/** The setting's old name. Still read, with a warning, until the servers
 * that set it have moved: an update can skip releases, so a server must
 * never quietly lose its limits because the old name stopped working. */
export const OLD_PLAN_SOURCE_SETTING = 'ENTITLEMENT_SOURCE'

/** Both names' values, read once: spaces dropped, case ignored, '' when
 * not set. The one place either name is read; `entitlementSource()` and
 * the startup check both start here. */
function planSourceValues(): { current: string; old: string } {
  return {
    current: read(PLAN_SOURCE_SETTING).toLowerCase(),
    old: read(OLD_PLAN_SOURCE_SETTING).toLowerCase(),
  }
}

/**
 * Whether the remote path is on, from `PLAN_ENTITLEMENT_SOURCE`, or from
 * the old `ENTITLEMENT_SOURCE` when the new one is not set. The only
 * reader of either name.
 *
 * Anything other than `remote` is `local`, including a typo. An unreadable
 * value falling back to the local path means a mistake here costs nothing;
 * falling back the other way would send traffic to a service the operator
 * never meant to enable.
 */
export function entitlementSource(): EntitlementSource {
  const { current, old } = planSourceValues()
  const value = current || old
  return value === 'remote' ? 'remote' : 'local'
}

/** Thrown at startup when both names are set to different values. The
 * message names both settings and neither value. */
export class PlanSourceSettingsDisagree extends Error {
  constructor() {
    super(
      `[accounts] ${PLAN_SOURCE_SETTING} and its old name ${OLD_PLAN_SOURCE_SETTING} are both set, to different values, ` +
        `so this server can't tell where plans and limits come from. Keep ${PLAN_SOURCE_SETTING}, remove ` +
        `${OLD_PLAN_SOURCE_SETTING}, then start the server again.`,
    )
    this.name = 'PlanSourceSettingsDisagree'
  }
}

/**
 * The startup check for the setting's two names. Returns the one warning
 * to log, or null when only the new name (or neither) is set. Throws
 * `PlanSourceSettingsDisagree` when both are set and differ, compared
 * after spaces are dropped and case is ignored, so a typo can't pass for
 * agreement.
 */
export function checkPlanSourceSetting(): string | null {
  const { current, old } = planSourceValues()
  if (!old) return null
  if (current && current !== old) throw new PlanSourceSettingsDisagree()
  return current
    ? `[accounts] ${OLD_PLAN_SOURCE_SETTING} is the old name of ${PLAN_SOURCE_SETTING}. Both are set and agree; remove ${OLD_PLAN_SOURCE_SETTING}.`
    : `[accounts] ${OLD_PLAN_SOURCE_SETTING} is the old name of ${PLAN_SOURCE_SETTING}. It still works for now. Copy its value into ${PLAN_SOURCE_SETTING}, which a settings sync may have added blank further down, then delete the ${OLD_PLAN_SOURCE_SETTING} line.`
}

/**
 * Whether one account covers the whole install, or each organization has
 * its own.
 *
 * Declared rather than worked out from whether the account key happens to
 * be set. Inferring it would let a multi-tenant install with a stray key
 * bill every tenant to one account, silently and looking
 * correct. Under `organization` the install-level values never answer for
 * an organization, whatever is in the environment: plan lookups and
 * recommendations ask per organization. The install key there belongs to
 * the server itself. It reads the shared OttoCloud model list and pays for
 * calls explicitly marked as the server's own, never a customer's.
 */
export function accountScope(): AccountScope {
  return read('ACCOUNT_SCOPE').toLowerCase() === 'organization' ? 'organization' : 'install'
}

/**
 * The one address OttoCloud serves everything from: its pages, the account
 * calls, run records and the model gateway (under `/v1`). The default for
 * `ACCOUNT_SERVICE_URL`, and the root every other OttoCloud address derives
 * from.
 */
export const ACCOUNT_SERVICE_DEFAULT_URL = 'https://cloud.ottotester.ai'

/**
 * The domain earlier releases used as OttoCloud's default. We do not own
 * it, so anything sent there could reach whoever registers it.
 *
 * Built from parts so the guard that keeps this domain out of the repo
 * (`scripts/__tests__/unowned-domain.test.mjs`) does not match its one
 * deliberate mention.
 */
const RETIRED_DOMAIN = ['ottocloud', 'ai'].join('.')

/** The settings an older install can hold an address on the retired
 * domain in: the two this module reads, and a supplier's model address,
 * which the installer used to write there. */
const ADDRESS_SETTING_PATTERN = /^(ACCOUNT_SERVICE_URL|TELEMETRY_URL|MODEL_BASE_URL_[A-Z0-9_]+)$/

function onRetiredDomain(url: URL): boolean {
  // A hostname may end in the DNS root dot ("example.com."), which `URL`
  // keeps and which still reaches the same host. Drop it before comparing.
  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  return host === RETIRED_DOMAIN || host.endsWith(`.${RETIRED_DOMAIN}`)
}

/**
 * An address moved off the retired domain onto OttoCloud's own, keeping
 * its path. Any other address comes back unchanged, so a self-hoster's
 * own collector or gateway is never touched.
 *
 * **Why the engine moves it rather than the operator.** `.env.example`
 * shipped the retired address as a live value and the installer wrote it
 * into the model address, and `pnpm env:sync` never changes a value
 * somebody has set. Without this, every install made before the move would
 * keep calling a domain anyone could register. {@link describeRetiredAddresses}
 * says so at boot, so the setting still gets fixed.
 */
export function withoutRetiredDomain(raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return raw
  }
  if (!onRetiredDomain(url)) return raw
  const path = url.pathname === '/' ? '' : url.pathname
  return `${ACCOUNT_SERVICE_DEFAULT_URL}${path}${url.search}${url.hash}`
}

/**
 * One warning per setting still holding the retired domain, for boot to
 * print. Returned rather than logged, like {@link describeAccountSetup}, so
 * it can be tested without booting. Addresses carry no secret, so naming
 * the replacement in full is safe.
 */
export function describeRetiredAddresses(env: NodeJS.ProcessEnv = process.env): string[] {
  const lines: string[] = []
  for (const [name, value] of Object.entries(env)) {
    if (!ADDRESS_SETTING_PATTERN.test(name)) continue
    const raw = (value ?? '').trim()
    if (!raw) continue
    const moved = withoutRetiredDomain(raw)
    if (moved === raw) continue
    // An address that breaks the address rule may hold a password or a
    // token, so it is named by its setting only.
    if (addressProblem(raw)) {
      lines.push(
        `[settings] ${name} points at a domain OttoTester no longer uses, and is being read on OttoCloud's current one. ` +
          `Change ${name} in .env. Its value is not shown here.`,
      )
      continue
    }
    lines.push(
      `[settings] ${name} points at ${raw}, a domain OttoTester no longer uses. ` +
        `It is being read as ${moved}. Change ${name} to that in .env.`,
    )
  }
  return lines
}

/**
 * Where the account service is. A setting with a default rather than a
 * constant, so a fork can point at its own.
 *
 * A query string or a fragment is refused here rather than allowed to build
 * a URL that cannot work. Without this the call fails as `unreachable`,
 * which points somebody at an outage of the service rather than at their
 * own configuration file, and they can spend a long time debugging somebody
 * else's system over their own typo.
 */
export function accountServiceUrl(env: NodeJS.ProcessEnv = process.env): string {
  // The one address problem that refuses. The others in `addressProblem`
  // only warn at boot for now, so a hosted install whose settings nobody can
  // see isn't taken down by the release that first checks them. The value
  // is left out: an address can hold a token or a password.
  if (addressProblem(configuredAccountServiceAddress(env)) === ADDRESS_QUERY_RULE) {
    throw new Error(
      `[accounts] ACCOUNT_SERVICE_URL should be the address of the service only, with no query string and no # part. Its value is not shown here.`,
    )
  }
  return withoutRetiredDomain(configuredAccountServiceAddress(env))
}

/**
 * The account service address as the person set it, never throwing: the
 * setting, or its default when unset, empty or only spaces. The one place
 * it is read. Checked as written, before the retired-domain rewrite, which
 * rebuilds the address and would drop a user name or password the person
 * should still be told about.
 */
export function configuredAccountServiceAddress(env: NodeJS.ProcessEnv = process.env): string {
  return (env.ACCOUNT_SERVICE_URL ?? '').trim() || ACCOUNT_SERVICE_DEFAULT_URL
}

/** The rule whose break refuses at boot today; the rest only warn. */
const ADDRESS_QUERY_RULE = 'must have no query string and no # part'

/**
 * What is wrong with an address, as a rule a person can act on, or null
 * when nothing is. The rule: no query string or `#` part, checked first
 * on the text as `accountServiceUrl` always has, then an absolute `http` or
 * `https` address with a host and no user name or password. Never includes
 * the value, which can hold a token or a password. Exported for its test.
 */
export function addressProblem(raw: string): string | null {
  if (raw.includes('?') || raw.includes('#')) return ADDRESS_QUERY_RULE
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return 'must be an absolute http or https address'
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'must start with http:// or https://'
  if (!url.hostname) return 'must name a host'
  if (url.username || url.password) return 'must not hold a user name or password'
  return null
}

/** One incomplete piece of a remote account setup: the setting, and what
 * is wrong with it. Never its value. */
export interface AccountSetupProblem {
  setting: string
  problem: string
}

/**
 * What is missing or wrong in this install's account setup, when it asks
 * OttoCloud for its plan and limits. Empty under `local`, which needs
 * nothing. Read with the same readers as everything else here, so it can't
 * disagree with what the entitlement path does.
 *
 * For now these only warn: boot logs each one as an error and
 * `/api/health` reports them, and the server still starts. Refusing to
 * start on them comes once the hosted settings are confirmed complete.
 */
export function accountSetupProblems(): AccountSetupProblem[] {
  if (entitlementSource() !== 'remote') return []
  const problems: AccountSetupProblem[] = []
  if (accountScope() === 'install' && !installAccount()) {
    problems.push({
      setting: ACCOUNT_KEY_SETTING,
      problem: 'is empty, so entitlement answers fall back to local rules until it is set',
    })
  }
  const wrong = addressProblem(configuredAccountServiceAddress())
  if (wrong) problems.push({ setting: 'ACCOUNT_SERVICE_URL', problem: wrong })
  return problems
}

/** The boot line for one problem. */
export function describeAccountSetupProblem(p: AccountSetupProblem): string {
  return `[accounts] Account setup for ${PLAN_SOURCE_SETTING}=remote is incomplete: ${p.setting} ${p.problem}.`
}

/**
 * What `/api/health` adds for the account setup: nothing when it is
 * complete, so a healthy install answers exactly as before, and otherwise
 * `status: "degraded"` with each problem by setting name.
 */
export function accountHealth(): { status: 'degraded'; problems: string[] } | null {
  const problems = accountSetupProblems()
  if (problems.length === 0) return null
  return { status: 'degraded', problems: problems.map(p => `${p.setting} ${p.problem} (needed with ${PLAN_SOURCE_SETTING}=remote)`) }
}

/**
 * OttoCloud's browser-facing base URL, or '' when this install has none.
 *
 * Distinct from `accountServiceUrl()`, which is the server-to-server API
 * address a browser cannot reach. This is where a customer's browser is sent
 * to start the sign-in handoff, so it carries whatever host and mount prefix
 * the account service's own web UI is served under (the engine adds
 * `/handoff/start`). The name follows the `*_PUBLIC_URL` convention already
 * used for `PHOENIX_PUBLIC_URL`.
 *
 * Validated with the same `SafeUrlSchema` the OAuth redirect uses, so a
 * dangerous scheme or a non-loopback http address is refused here rather than
 * navigated to. Throws on a bad value; `index.ts` calls this at boot so that
 * failure is a boot refusal, not a per-request 500 later.
 */
export function accountServicePublicUrl(): string {
  const raw = read('ACCOUNT_SERVICE_PUBLIC_URL')
  if (raw === '') return ''
  const checked = SafeUrlSchema.safeParse(raw)
  if (!checked.success) {
    throw new Error(
      `[accounts] ACCOUNT_SERVICE_PUBLIC_URL is not a usable browser address: ` +
        `${checked.error.issues.map((i) => i.message).join('; ')}. Got: ${raw}`,
    )
  }
  // A base address, not a redirect. `SafeUrlSchema` allows a query string and
  // a fragment, but `billingHandoffStartUrl()` appends `/handoff/start` to
  // this, which would land AFTER them ("...?tenant=1/handoff/start"). Refuse
  // both here, the same rule `accountServiceUrl()` applies to its address.
  if (raw.includes('?') || raw.includes('#')) {
    throw new Error(
      `[accounts] ACCOUNT_SERVICE_PUBLIC_URL is "${raw}". It should be the address of the service only, with no query string and no # part.`,
    )
  }
  return raw
}

/**
 * The absolute URL the billing gate's button sends a customer to, or null
 * when this install hands nobody to the account service.
 *
 * Present only when BOTH halves of the handoff are configured: the engine is
 * an OAuth provider (`accountServiceOAuthClient()` is non-null) AND the
 * browser-facing address is set. Either one missing and the button has
 * nowhere to go, so the gate hides it rather than lead a customer to a dead
 * end.
 *
 * A PARTIAL OAuth config is not "absent": `accountServiceOAuthClient()` throws
 * on it today, by design, and that throw is left to propagate rather than
 * collapsed into a null. In a running server it never reaches here, because
 * the same partial config already fails boot in auth setup; leaving the throw
 * keeps this honest if that ever changes.
 */
export function billingHandoffStartUrl(): string | null {
  const oauth = accountServiceOAuthClient()
  if (!oauth) return null
  const base = accountServicePublicUrl()
  if (!base) return null
  return `${base.replace(/\/+$/, '')}/handoff/start`
}

/**
 * How long to wait for an answer before treating the call as unanswered.
 *
 * A setting rather than a constant, because only the service knows how much
 * work is behind that call and it is more than it looks: finding the
 * account, listing its live credentials, summing a ledger, then two
 * charged-since queries for the daily and monthly limits. Three seconds is
 * comfortable warm and on one machine, and less obviously so on a cold
 * connection pool, right after a deploy, or once a ledger has size behind
 * it.
 *
 * The failure it guards is quiet rather than loud. A timeout lets the run
 * proceed unbilled, so a value slightly too short costs money with nobody
 * noticing, while one too long makes starting a run feel slow. Being able
 * to move it without a release is worth one setting.
 */
export function accountServiceTimeoutMs(): number {
  const raw = read('ACCOUNT_SERVICE_TIMEOUT_MS')
  if (raw === '') return 3_000
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 3_000
}

/**
 * The setting that holds the install's account key.
 *
 * It is the account service's own model key, the same setting
 * `infrastructure/llm/supplierSettings.ts` derives for that supplier, so a
 * user sets one key and it covers both the model calls and the spending
 * check. Written out here rather than imported, because that module already
 * imports this one. A test holds the two equal.
 */
export const ACCOUNT_KEY_SETTING = 'MODEL_API_KEY_OTTOCLOUD'

/**
 * The one account key configured for the whole install, or null when it is
 * not set up. With none, the entitlement port answers "not ours to say"
 * instead of failing runs.
 *
 * An `ACCOUNT_ID` or `ACCOUNT_CREDENTIAL` left in an older `.env` is
 * ignored.
 */
export function installAccount(): AccountKey | null {
  const credential = read(ACCOUNT_KEY_SETTING)
  return credential ? { credential } : null
}

/**
 * One line at boot, naming what is in force.
 *
 * The `install` line says every organization bills to one account.
 * That is the sentence that catches the dangerous misconfiguration: a
 * multi-tenant install left on `install` scope looks entirely healthy and
 * bills every tenant to one account, and this is the only place it becomes
 * visible before an invoice does.
 */
export function describeAccountSetup(): string {
  if (entitlementSource() === 'local') {
    return `[accounts] entitlement answers come from local billing (${PLAN_SOURCE_SETTING}=local).`
  }
  const scope = accountScope()
  // `accountServiceUrl()` still refuses a query string or # part, as before.
  // An address breaking the rest of the rule is named by its setting, since
  // it may hold a password or a token; its problem is logged on its own line.
  const url = accountServiceUrl()
  const where = addressProblem(url) ? 'the address in ACCOUNT_SERVICE_URL' : url
  if (scope === 'organization') {
    return `[accounts] entitlement answers come from ${where} (${PLAN_SOURCE_SETTING}=remote), one account per organization.`
  }
  return installAccount()
    ? `[accounts] entitlement answers come from ${where} (${PLAN_SOURCE_SETTING}=remote), and every organization on this install bills to the one account that ${ACCOUNT_KEY_SETTING} belongs to.`
    : `[accounts] ${PLAN_SOURCE_SETTING}=remote but no account is configured. Nothing will be asked, and runs proceed under local rules. Set ${ACCOUNT_KEY_SETTING}, or run the installer.`
}
