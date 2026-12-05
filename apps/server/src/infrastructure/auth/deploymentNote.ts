/**
 * Short-lived signed notes that say which deployment is calling, and for
 * which organization.
 *
 * **What this replaces.** The account service has to know whose bill an AI
 * call goes on. The obvious way is a credential per customer, stored on this
 * side and sent as a bearer token. That means a secret per customer to
 * encrypt at rest, rotate, and keep in step across two systems. This holds
 * one signing key for the whole deployment and nothing per customer: each
 * call carries a note we sign, the account service verifies it against a
 * public key it was configured with, and no secret ever crosses.
 *
 * **One purpose today: the call note.** A signed-note sign-in handoff once
 * shared this module as a second purpose; it was replaced by an OAuth handoff
 * and removed. What remains is the per-call note, and the module is
 * kept purpose-keyed so a second kind of note can return without reshaping it.
 *
 * **`iss` is not authoritative and must never be treated as one.** The
 * verifying side establishes the deployment from which registered key
 * verified the signature, never from this claim. A field inside the note is
 * chosen by whoever holds the key that signs it, so it can set nothing the
 * far side acts on. It is here because it is useful in a log.
 *
 * **Dormant unless configured.** No key, no notes, and every caller falls
 * back to the stored credential a self-hoster pastes in. There is
 * deliberately no separate on-off setting: a flag and a key can disagree,
 * and then two things have to be right instead of one. Matches
 * `accountCatalog.ts`, where the account credential is itself the
 * configuration.
 *
 * **Absent, working and broken are three states, not two.** A setting that is
 * present and unusable must never read as absent. It did in the first
 * version: a malformed key reported "this install signs no notes" at boot and
 * then threw on the first call, so the line said the opposite of the truth
 * about the one misconfiguration it exists to expose.
 *
 * Layer: `infrastructure/`. It is a crypto and identity primitive with no
 * knowledge of domain objects, sitting beside `crypto/` and the rest of
 * `auth/`.
 */
import { importJWK, SignJWT, type JWTPayload, type KeyObject } from 'jose'

/** The one algorithm either side accepts. The verifying side pins this too,
 * and refuses anything else explicitly rather than relying on the key type
 * to reject it: `alg: none` and an HS256 note using the public key as the
 * shared secret are the two oldest attacks on this format. */
const ALG = 'EdDSA'

/** Who the note is for. A logical name rather than an address, because the
 * service's address is a setting a fork can change and the audience should
 * not move when it does. */
const AUDIENCE = 'otto-account-service'

/**
 * How long a note is good for, in seconds, measured from when it was signed.
 *
 * A call note only has to survive being sent, not the length of the AI call
 * behind it, so two minutes is generous.
 *
 * Both sides allow 30 seconds of clock disagreement either way. That number
 * is written down rather than left to a default because without it the two
 * minutes is really two minutes minus whatever two clocks differ by, and
 * nothing in a test would ever discover that.
 */
const LIFETIME_SECONDS = { call: 120 } as const

/** Which key signs a note. The verifying side learns this from which key
 * verified the signature, so it is never written into the note itself. */
export type NotePurpose = keyof typeof LIFETIME_SECONDS

/** The setting holding each private key. Generic names: what the key does,
 * not who consumes it. */
const KEY_SETTING: Record<NotePurpose, string> = {
  call: 'CALL_NOTE_SIGNING_KEY',
}

const PURPOSES = Object.keys(KEY_SETTING) as NotePurpose[]

/**
 * Why the deployment name lives inside the key rather than in a setting of
 * its own.
 *
 * The verifying side establishes the deployment from whichever registered key
 * verified the signature, and refuses a note whose `iss` disagrees with what
 * that key is registered under. A separate setting makes that disagreement
 * easy to cause and awful to diagnose: deploy production's key beside
 * staging's name and every note fails, reported as a signature problem rather
 * than as the configuration problem it is.
 *
 * Carrying the name in the same value as the key means the two cannot drift,
 * because there is one setting rather than two that have to agree. A key and
 * the name it is registered under are one fact. The account service reads the
 * name out of the key it verified for the same reason, so there is nowhere on
 * either side to type a deployment name that could be wrong.
 *
 * A JWK takes members beyond the registered ones, so this is an extension of
 * our own setting format rather than a misuse. It is also NOT the install
 * identity in `domain/telemetry`: that exists and would have been reuse, but
 * it lives in Mongo, so it would put a database round trip on every AI call
 * to fill in a field nothing is allowed to act on, and `infrastructure/`
 * cannot import `domain/` anyway.
 */
const DEPLOYMENT_MEMBER = 'otto_deployment'

interface LoadedKey {
  key: KeyObject
  kid: string
  /** The name the far side has this key registered under, and therefore the
   * only value `iss` may take on a note signed with it. */
  deployment: string
}

/** The configured key, resolved: usable, or present but unusable. */
interface KeySet {
  usable: Partial<Record<NotePurpose, LoadedKey>>
  /** A setting that is present and cannot be used, with a reason safe to
   * print. Absent settings never appear here: those are the normal state. */
  broken: { purpose: NotePurpose; setting: string; reason: string }[]
}

/** Parsing the JWK on every AI call would be wasteful, so the resolved set
 * is kept against the exact setting values it came from. Keyed on the values
 * rather than their names so a rotation is picked up without a restart and a
 * test that changes a key is never served a stale one. In memory only;
 * nothing about signing is persisted. */
let cache: { raw: string; set: KeySet } | null = null

/** One setting, parsed, or a reason it cannot be used. A reason never
 * contains the value: a malformed secret is still a secret. */
async function parseOne(
  purpose: NotePurpose,
  raw: string,
): Promise<LoadedKey | { reason: string }> {
  const setting = KEY_SETTING[purpose]

  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'))
  } catch {
    return { reason: `${setting} is not a base64-encoded JWK` }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { reason: `${setting} is not a JWK object` }
  }
  const jwk = parsed as Record<string, unknown>

  const kid = typeof jwk['kid'] === 'string' ? jwk['kid'].trim() : ''
  if (kid === '') {
    return { reason: `${setting} has no "kid", and the far side selects a key by it` }
  }

  const deployment = typeof jwk[DEPLOYMENT_MEMBER] === 'string' ? jwk[DEPLOYMENT_MEMBER].trim() : ''
  if (deployment === '') {
    return {
      reason:
        `${setting} has no "${DEPLOYMENT_MEMBER}", which names the deployment this key is `
        + 'registered under',
    }
  }

  try {
    const key = (await importJWK(jwk, ALG)) as KeyObject
    return { key, kid, deployment }
  } catch {
    return { reason: `${setting} is not a usable ${ALG} private key` }
  }
}

/**
 * Resolve the configured key: parse it, or record it as present but unusable.
 *
 * Kept as a set over purposes even though there is one today, so a second kind
 * of note can return without reshaping the caller-facing functions. When more
 * than one purpose exists again, the check that their keys are distinct
 * material with distinct ids belongs here (that is what the earlier two-key
 * design enforced, removed with the handoff purpose).
 */
async function loadAll(): Promise<KeySet> {
  const rawByPurpose = PURPOSES.map((p) => [p, (process.env[KEY_SETTING[p]] ?? '').trim()] as const)
  const fingerprint = JSON.stringify(rawByPurpose)
  if (cache && cache.raw === fingerprint) return cache.set

  const set: KeySet = { usable: {}, broken: [] }

  for (const [purpose, raw] of rawByPurpose) {
    if (raw === '') continue
    const parsed = await parseOne(purpose, raw)
    if ('reason' in parsed) {
      set.broken.push({ purpose, setting: KEY_SETTING[purpose], reason: parsed.reason })
    } else {
      set.usable[purpose] = parsed
    }
  }

  cache = { raw: fingerprint, set }
  return set
}

/**
 * The key for a purpose.
 *
 * Three outcomes, and telling them apart is the point. A usable key. Null
 * when the setting is absent, which is every install we do not run. A throw
 * when the setting is present and wrong, because a deployment that meant to
 * sign and cannot must fail loudly: quietly behaving like a self-hosted
 * install would send AI calls out under the wrong credential and bill nobody.
 */
async function keyFor(purpose: NotePurpose): Promise<LoadedKey | null> {
  const set = await loadAll()
  const usable = set.usable[purpose]
  if (usable) return usable

  const broken = set.broken.find((b) => b.purpose === purpose)
  if (broken) throw new Error(broken.reason)
  return null
}

/** Whether this deployment can sign notes of a given kind. Throws when the
 * setting is present and unusable rather than answering false, so a broken
 * key is never mistaken for a deliberate absence. */
export async function canSignNotes(purpose: NotePurpose): Promise<boolean> {
  return (await keyFor(purpose)) !== null
}

/** What a note says, beyond the claims every note carries. */
export interface NoteSubject {
  /** The organization the note is about. The far side resolves this to an
   * account through its own link table; we never learn which account. */
  orgId: string
}

/**
 * Sign a note, or return null when this deployment holds no key for that
 * purpose.
 *
 * Null rather than throwing, because "no key" is the normal state of every
 * install we do not run and the caller's job is then to fall back to the
 * stored credential. A present-but-unusable key still throws, per
 * {@link keyFor}.
 */
export async function signNote(
  purpose: NotePurpose,
  subject: NoteSubject,
): Promise<string | null> {
  const loaded = await keyFor(purpose)
  if (!loaded) return null

  if (subject.orgId.trim() === '') {
    // Refused rather than signed with an empty organization. A note naming
    // nobody would verify, and then the far side has to decide what an absent
    // organization means, which is exactly the kind of question a signature
    // should have settled.
    throw new Error('a note needs an organization to be about')
  }
  const payload: JWTPayload = { org: subject.orgId }

  return new SignJWT(payload)
    .setProtectedHeader({ alg: ALG, kid: loaded.kid })
    .setIssuer(loaded.deployment)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${LIFETIME_SECONDS[purpose]}s`)
    .setJti(crypto.randomUUID())
    .sign(loaded.key)
}

/**
 * One line at boot saying whether this deployment signs notes.
 *
 * Names purposes, key ids and deployment names, never key material. A key id
 * and a deployment name are both public labels the far side already holds, so
 * they are safe in a log and are the only things that make "the wrong key is
 * configured" diagnosable without asking anybody to print a secret.
 *
 * **A present-but-broken setting is named, not swallowed.** Both reviewers of
 * the pull request that added this file caught the same thing: discarding load
 * errors made a malformed key report "this install signs no notes", and then
 * the first call threw. The line said the opposite of the truth about the one
 * misconfiguration it exists to expose.
 *
 * It still does not throw. A boot line that crashed would make one bad setting
 * look like the process failing to start, which is a worse diagnostic than a
 * sentence naming the setting.
 */
export async function describeNoteSigning(): Promise<string> {
  const set = await loadAll()
  const working = PURPOSES.map((p) => [p, set.usable[p]] as const).filter(
    (e): e is readonly [NotePurpose, LoadedKey] => e[1] !== undefined,
  )

  const parts: string[] = []

  if (working.length > 0) {
    const names = [...new Set(working.map(([, k]) => k.deployment))]
    const naming =
      names.length === 1
        ? `as "${names[0]}"`
        : `as ${names.map((n) => `"${n}"`).join(' AND ')}, which disagree`
    parts.push(`signing ${naming} for: ${working.map(([p, k]) => `${p} (key ${k.kid})`).join(', ')}`)
  }

  for (const b of set.broken) parts.push(`${b.setting} is set but cannot be used: ${b.reason}`)

  if (parts.length === 0) {
    return '[notes] this install signs no notes, so AI calls use its own stored credential.'
  }
  return `[notes] ${parts.join('. ')}.`
}

/** Drops parsed keys. For tests that change the settings between cases. */
export function forgetSigningKeys(): void {
  cache = null
}
