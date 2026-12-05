/**
 * What a signed note says, and what it refuses to say. (The handoff
 * purpose was removed, leaving the per-call note.)
 *
 * The criteria this file covers are the ones that can be checked without the
 * account service: a note carries no credential, notes and keys stay out of
 * every message, every note names the deployment, and an install with no key
 * signs nothing at all.
 *
 * **Why the dormancy cases come first.** Every install we do not run is in
 * that state, so it is the behavior most installs will ever see, and it is
 * the one that would be broken silently: a signer that threw on a missing key
 * instead of declining would take down a self-hosted install on its first AI
 * call, and nothing about this design would look responsible for it.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { decodeJwt, decodeProtectedHeader, exportJWK, generateKeyPair, jwtVerify } from 'jose'
import {
  canSignNotes,
  describeNoteSigning,
  forgetSigningKeys,
  signNote,
  type NotePurpose,
} from '../deploymentNote.js'

const SETTING: Record<NotePurpose, string> = {
  call: 'CALL_NOTE_SIGNING_KEY',
}

/** A fresh Ed25519 pair, with the private half encoded the way the setting
 * takes it: a base64 JWK carrying its own key id. */
async function keyPair(kid: string, deployment = 'ottotester-prod') {
  const { privateKey, publicKey } = await generateKeyPair('EdDSA', {
    crv: 'Ed25519',
    extractable: true,
  })
  const jwk = { ...(await exportJWK(privateKey)), kid, otto_deployment: deployment }
  return {
    setting: Buffer.from(JSON.stringify(jwk), 'utf8').toString('base64'),
    publicKey,
  }
}

const saved: Record<string, string | undefined> = {}
const KEYS = ['CALL_NOTE_SIGNING_KEY']

beforeEach(() => {
  for (const k of KEYS) {
    saved[k] = process.env[k]
    delete process.env[k]
  }
  forgetSigningKeys()
})

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  forgetSigningKeys()
})

describe('an install that signs nothing', () => {
  it('declines rather than failing', async () => {
    // This is every install we do not run.
    expect(await canSignNotes('call')).toBe(false)
    expect(await signNote('call', { orgId: 'org_7f3a' })).toBeNull()
  })

  it('says so at boot in words an operator can act on', async () => {
    expect(await describeNoteSigning()).toContain('signs no notes')
  })
})

describe('what a call note says', () => {
  beforeEach(async () => {
    process.env[SETTING.call] = (await keyPair('k-call-1')).setting
  })

  it('names the organization and the deployment, and carries no credential', async () => {
    // The absence matters more than the presence: a note that carried a key
    // would put the thing this design exists to avoid back on the wire.
    const note = (await signNote('call', { orgId: 'org_7f3a' }))!
    const claims = decodeJwt(note)

    expect(claims.org).toBe('org_7f3a')
    expect(claims.iss).toBe('ottotester-prod')
    expect(claims.aud).toBe('otto-account-service')
    expect(claims.jti).toBeTypeOf('string')

    const serialized = JSON.stringify(claims)
    for (const forbidden of ['BEGIN', 'PRIVATE', 'Bearer', 'credential', 'secret']) {
      expect(serialized).not.toContain(forbidden)
    }
  })

  it('carries no person, because a call is made by a deployment', async () => {
    const claims = decodeJwt((await signNote('call', { orgId: 'org_7f3a' }))!)
    expect(claims.sub).toBeUndefined()
  })

  it('carries neither address nor name', async () => {
    // A call is made for an organization, not by a person, so the payload is
    // just the organization — no contact fields ride on it.
    const claims = decodeJwt((await signNote('call', { orgId: 'org_7f3a' }))!) as Record<
      string,
      unknown
    >
    expect(claims.email).toBeUndefined()
    expect(claims.name).toBeUndefined()
  })

  it('carries no purpose claim, because the key is what says the purpose', async () => {
    // If the purpose were in the note, whoever held this key could assert
    // another purpose and be trusted on it.
    const claims = decodeJwt((await signNote('call', { orgId: 'org_7f3a' }))!) as Record<
      string,
      unknown
    >
    for (const key of ['purpose', 'kind', 'use', 'scope', 'typ']) {
      expect(claims[key]).toBeUndefined()
    }
  })

  it('names its key in the header, and pins the algorithm', async () => {
    const header = decodeProtectedHeader((await signNote('call', { orgId: 'org_7f3a' }))!)
    expect(header.alg).toBe('EdDSA')
    expect(header.kid).toBe('k-call-1')
  })

  it('expires in two minutes', async () => {
    const claims = decodeJwt((await signNote('call', { orgId: 'org_7f3a' }))!)
    expect(claims.exp! - claims.iat!).toBe(120)
  })

  it('verifies against the public half, and only against it', async () => {
    const mine = await keyPair('k-mine')
    const theirs = await keyPair('k-theirs')
    process.env[SETTING.call] = mine.setting
    forgetSigningKeys()

    const note = (await signNote('call', { orgId: 'org_7f3a' }))!
    await expect(jwtVerify(note, mine.publicKey, { audience: 'otto-account-service' }))
      .resolves.toBeDefined()
    await expect(jwtVerify(note, theirs.publicKey)).rejects.toThrow()
  })
})

describe('the issuer always matches the key that signed it', () => {
  it('takes the issuer from the key', async () => {
    // What the far side checks: it establishes the deployment from the key
    // that verified, and refuses a note whose issuer disagrees. So this is
    // the assertion that stops that failure reaching their logs looking like
    // a signature problem.
    process.env[SETTING.call] = (await keyPair('k-call', 'ottotester-prod')).setting
    forgetSigningKeys()
    expect(decodeJwt((await signNote('call', { orgId: 'o1' }))!).iss).toBe('ottotester-prod')
  })

  it('follows the key rather than a deployment-wide default', async () => {
    // A staging key deployed by mistake issues as staging, so the far side
    // refuses it against a production registration instead of accepting a
    // note that claims to be production.
    process.env[SETTING.call] = (await keyPair('k-call', 'ottotester-staging')).setting
    forgetSigningKeys()
    expect(decodeJwt((await signNote('call', { orgId: 'o1' }))!).iss).toBe('ottotester-staging')
  })
})

describe('a rotated key is picked up without a restart', () => {
  it('signs with the replacement key once the setting value changes', async () => {
    // The cache is keyed on the raw setting value, not cleared by a restart,
    // so a rotation must take effect on its own. Assert on WHICH key signed,
    // by verifying the note, so a stale-cache regression cannot pass.
    const oldKey = await keyPair('k-old')
    const newKey = await keyPair('k-new')

    process.env[SETTING.call] = oldKey.setting
    const before = (await signNote('call', { orgId: 'o1' }))!
    await expect(jwtVerify(before, oldKey.publicKey)).resolves.toBeDefined()

    // Rotate the value WITHOUT clearing the cache.
    process.env[SETTING.call] = newKey.setting
    const after = (await signNote('call', { orgId: 'o1' }))!
    await expect(jwtVerify(after, newKey.publicKey)).resolves.toBeDefined()
    await expect(jwtVerify(after, oldKey.publicKey)).rejects.toThrow()
  })
})

describe('a note always names something real', () => {
  beforeEach(async () => {
    process.env[SETTING.call] = (await keyPair('k1')).setting
  })

  it.each(['', '   '])('refuses to sign for an empty organization: %j', async (orgId) => {
    // A note naming nobody would verify, and then the far side has to decide
    // what an absent organization means. A signature should have settled it.
    await expect(signNote('call', { orgId })).rejects.toThrow(/organization/i)
  })

  it('gives every note its own id', async () => {
    const a = decodeJwt((await signNote('call', { orgId: 'o1' }))!)
    const b = decodeJwt((await signNote('call', { orgId: 'o1' }))!)
    expect(a.jti).not.toBe(b.jti)
  })
})

describe('a broken setting is not an absent one', () => {
  it('says the setting is set but unusable, rather than that nothing is configured', async () => {
    // The first version of this file reported "signs no notes" for a malformed
    // key and then threw on the first call, so the boot line said the opposite
    // of the truth about the one misconfiguration it exists to expose.
    process.env[SETTING.call] = 'not-a-key'
    forgetSigningKeys()

    const line = await describeNoteSigning()
    expect(line).toContain('CALL_NOTE_SIGNING_KEY is set but cannot be used')
    expect(line).not.toContain('signs no notes')
  })

  it('throws rather than declining, so a caller never falls back silently', async () => {
    // Declining would send AI calls out under the stored credential on a
    // deployment that meant to sign, billing nobody and looking healthy.
    process.env[SETTING.call] = 'not-a-key'
    forgetSigningKeys()
    await expect(canSignNotes('call')).rejects.toThrow(/CALL_NOTE_SIGNING_KEY/)
    await expect(signNote('call', { orgId: 'o1' })).rejects.toThrow(/CALL_NOTE_SIGNING_KEY/)
  })
})

describe('nothing ever quotes a key', () => {
  it('refuses a malformed setting without printing it', async () => {
    // A malformed secret is still a secret, and an error that pastes it into a
    // log has published it to everyone who can read logs.
    const notBase64Json = Buffer.from('this is not a jwk', 'utf8').toString('base64')
    process.env[SETTING.call] = notBase64Json
    forgetSigningKeys()

    await expect(signNote('call', { orgId: 'o1' })).rejects.toThrow(
      /CALL_NOTE_SIGNING_KEY is not a base64-encoded JWK/,
    )
    forgetSigningKeys()
    await expect(signNote('call', { orgId: 'o1' })).rejects.not.toThrow(
      new RegExp(notBase64Json.slice(0, 16)),
    )
  })

  it('refuses a key that does not name its deployment', async () => {
    // The property the deployment-in-the-key buys: there is no second setting
    // to disagree with, so a note's issuer cannot drift from the registration
    // its key was issued under.
    const { privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true })
    const noName = Buffer.from(
      JSON.stringify({ ...(await exportJWK(privateKey)), kid: 'k1' }),
      'utf8',
    ).toString('base64')
    process.env[SETTING.call] = noName
    forgetSigningKeys()

    await expect(signNote('call', { orgId: 'o1' })).rejects.toThrow(/otto_deployment/)
  })

  it('refuses a key with no id, because the far side selects on it', async () => {
    const { privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true })
    const noKid = Buffer.from(JSON.stringify(await exportJWK(privateKey)), 'utf8').toString('base64')
    process.env[SETTING.call] = noKid
    forgetSigningKeys()

    await expect(signNote('call', { orgId: 'o1' })).rejects.toThrow(/kid/)
  })

  it('names key ids at boot but never key material', async () => {
    const call = await keyPair('k-call-7')
    process.env[SETTING.call] = call.setting
    forgetSigningKeys()

    const line = await describeNoteSigning()
    expect(line).toContain('ottotester-prod')
    expect(line).toContain('k-call-7')
    expect(line).not.toContain(call.setting)
    expect(line).not.toMatch(/"d"\s*:/)
  })
})
