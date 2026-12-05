/**
 * The organization survives the trip from a caller to a signed note.
 *
 * **Why this file exists at all.** Every other test here proves the pieces
 * work: the signer signs, the adapter attaches, the cache separates. None of
 * them notices if the organization simply never arrives, because a call with
 * no organization is a legitimate shape that falls back to the stored
 * credential and looks entirely healthy. The value would be dropped in
 * silence and every test would still pass.
 *
 * That is the failure this codebase's guidance calls an untraced path: the
 * type accepts the field, the producer sets it, everything above the gap
 * passes, and the value is never there. So these assert the hops rather than
 * the ends.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { decodeJwt, exportJWK, generateKeyPair } from 'jose'
import { forgetSigningKeys } from '@server/infrastructure/auth/deploymentNote.js'
import { __resetModelClients } from '../modelClients.js'
import { resolveModel, type CallBilling } from '../index.js'
import { z } from 'zod'
import { runJudge } from '@server/application/agents/auditor/judge.js'
import { judgeHintActionability } from '@server/domain/hints/hintSpec.js'

const CALL_KEY = 'CALL_NOTE_SIGNING_KEY'
const GATEWAY = 'http://gateway.test/v1'

async function signingKey() {
  const { privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true })
  const jwk = {
    ...(await exportJWK(privateKey)),
    kid: 'k-call',
    otto_deployment: 'ottotester-prod',
  }
  return Buffer.from(JSON.stringify(jwk), 'utf8').toString('base64')
}

function captureFetch() {
  const seen: (string | null)[] = []
  const fetchMock = vi.fn(
    async (_input: unknown, init?: Parameters<typeof globalThis.fetch>[1]) => {
      seen.push(new Headers(init?.headers).get('authorization'))
      return new Response(
        JSON.stringify({
          id: 'x',
          object: 'chat.completion',
          created: 0,
          model: 'm',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    },
  )
  return { seen, fetchMock }
}

const PROMPT = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }]

/** A call that names no one. The type no longer allows it, so a real call
 * site cannot write this; these tests force it to prove the runtime layer
 * behind the type still refuses, or still serves where nothing is billed. */
const NO_BILLING = undefined as unknown as CallBilling

/** `resolveModel` returns a union with the bare-string form the adapters
 * never produce. Narrowing once keeps each case readable. */
function generator(model: ReturnType<typeof resolveModel>) {
  if (typeof model === 'string') throw new Error('expected a built model, not a spec string')
  return model
}

const saved: Record<string, string | undefined> = {}
const TOUCHED = [CALL_KEY, 'MODEL_BASE_URL_OTTOCLOUD', 'MODEL_API_KEY_OTTOCLOUD']

beforeEach(() => {
  for (const k of TOUCHED) {
    saved[k] = process.env[k]
    delete process.env[k]
  }
  process.env['MODEL_BASE_URL_OTTOCLOUD'] = GATEWAY
  forgetSigningKeys()
  __resetModelClients()
})

afterEach(() => {
  for (const k of TOUCHED) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  forgetSigningKeys()
  __resetModelClients()
  vi.restoreAllMocks()
})

describe('an organization handed to resolveModel reaches the note', () => {
  beforeEach(async () => {
    process.env[CALL_KEY] = await signingKey()
    forgetSigningKeys()
    __resetModelClients()
  })

  it('arrives on the request, all the way from the argument', async () => {
    // The whole hop under test: resolveModel -> configFor -> chatModel ->
    // the adapter's signing fetch -> the note's `org` claim.
    const { seen, fetchMock } = captureFetch()
    vi.stubGlobal('fetch', fetchMock)

    await generator(resolveModel('ottocloud:maker/model', { orgId: 'org_7f3a' })).doGenerate({
      prompt: PROMPT,
    })

    const claims = decodeJwt(seen[0]!.slice('Bearer '.length))
    expect(claims.org).toBe('org_7f3a')
  })

  it('sends the note, not the install key, when the server has a key of its own', async () => {
    // A hosted server sets its own OttoCloud key so it can read the model
    // list. That key reaches the client through `configFor`, so it is right
    // there to compete with the note. The customer's call must still go out
    // on the note naming them, or their work would be billed to us.
    process.env['MODEL_API_KEY_OTTOCLOUD'] = 'install-own-key'
    const { seen, fetchMock } = captureFetch()
    vi.stubGlobal('fetch', fetchMock)

    await generator(resolveModel('ottocloud:maker/model', { orgId: 'org_7f3a' })).doGenerate({
      prompt: PROMPT,
    })

    expect(seen[0]).not.toBe('Bearer install-own-key')
    expect(decodeJwt(seen[0]!.slice('Bearer '.length)).org).toBe('org_7f3a')
  })

  it('refuses a call that says neither who it is for nor that it is ours', async () => {
    // The silent money leak, made loud. A path nobody remembered to wire
    // would otherwise send the install's own credential and charge us for a
    // customer's work, with nothing failing anywhere. There are more such
    // paths than this slice wires, so the refusal is what stops the first
    // deployment that turns signing on from paying for them.
    process.env['MODEL_API_KEY_OTTOCLOUD'] = 'install-own-key'
    const { fetchMock } = captureFetch()
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      generator(resolveModel('ottocloud:maker/model', NO_BILLING)).doGenerate({ prompt: PROMPT }),
    ).rejects.toThrow(/without saying which customer/i)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('bills the install when a caller says outright that the work is ours', async () => {
    // The model-verification sweep. Declared rather than left blank, so a
    // deliberate install-level call and a forgotten organization cannot look
    // the same.
    // Both halves: the account module treats a half-configured pair as no
    // account at all, so one without the other resolves no credential.
    process.env['MODEL_API_KEY_OTTOCLOUD'] = 'install-own-key'
    const { seen, fetchMock } = captureFetch()
    vi.stubGlobal('fetch', fetchMock)

    await generator(
      resolveModel('ottocloud:maker/model', { billsInstall: true }),
    ).doGenerate({ prompt: PROMPT })

    expect(seen[0]).toBe('Bearer install-own-key')
  })

  it('still refuses a call that names no one after the server has done its own work', async () => {
    // The cache used to key only on the organization, so a call with none
    // shared the slot the model check had just filled with a client paying
    // on the server's key. The refusal was skipped and the call was charged
    // to the server. Whether a client bills the install is now in the key.
    process.env['MODEL_API_KEY_OTTOCLOUD'] = 'install-own-key'
    const { seen, fetchMock } = captureFetch()
    vi.stubGlobal('fetch', fetchMock)

    await generator(resolveModel('ottocloud:maker/model', { billsInstall: true })).doGenerate({ prompt: PROMPT })
    expect(seen[0]).toBe('Bearer install-own-key')

    await expect(
      generator(resolveModel('ottocloud:maker/model', NO_BILLING)).doGenerate({ prompt: PROMPT }),
    ).rejects.toThrow(/without saying which customer/i)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("charges the auditor's grading call to the organization being graded", async () => {
    // The auditor, proposal scoring and both duplicate checks reach the
    // model through runJudge, which once carried no organization at all.
    process.env['MODEL_API_KEY_OTTOCLOUD'] = 'install-own-key'
    const { seen, fetchMock } = captureFetch()
    vi.stubGlobal('fetch', fetchMock)

    await runJudge({
      systemPrompt: 'grade',
      userPrompt: 'the script',
      schema: z.object({ score: z.number() }),
      ctx: { runId: 'run-1', kind: 'gen-quality' },
      billing: { orgId: 'org_graded' },
      model: 'ottocloud:maker/model',
      temperature: 0,
    })

    expect(seen.length).toBeGreaterThan(0)
    for (const header of seen) {
      expect(header).not.toBe('Bearer install-own-key')
      expect(decodeJwt(header!.slice('Bearer '.length)).org).toBe('org_graded')
    }
  })

  it("charges the hint judge's call to the run's organization", async () => {
    process.env['MODEL_API_KEY_OTTOCLOUD'] = 'install-own-key'
    const { seen, fetchMock } = captureFetch()
    vi.stubGlobal('fetch', fetchMock)

    await judgeHintActionability(
      { category: 'selector', pattern: 'use the label', confidence: 0.9 } as never,
      { model: 'ottocloud:maker/model', systemPrompt: 'JUDGE', billing: { orgId: 'org_hints' } },
    )

    expect(seen.length).toBeGreaterThan(0)
    expect(decodeJwt(seen[0]!.slice('Bearer '.length)).org).toBe('org_hints')
  })

  it('never refuses another supplier, whose own key pays', async () => {
    // The refusal is about OUR gateway billing OUR account. A call on the
    // customer's own OpenAI key is none of this mechanism's business.
    process.env['MODEL_API_KEY_OPENAI'] = 'sk-theirs'
    const { seen, fetchMock } = captureFetch()
    vi.stubGlobal('fetch', fetchMock)

    await generator(resolveModel('openai:gpt-x', NO_BILLING)).doGenerate({ prompt: PROMPT })

    expect(seen[0]).toBe('Bearer sk-theirs')
    delete process.env['MODEL_API_KEY_OPENAI']
  })

  it('bills each organization its own calls, through one resolver', async () => {
    // Guards the cache key. Without the organization in it, the second
    // caller would be served the first one's signing client and every one of
    // its calls would land on the wrong account, with nothing failing.
    const { seen, fetchMock } = captureFetch()
    vi.stubGlobal('fetch', fetchMock)

    await generator(resolveModel('ottocloud:m', { orgId: 'org_aaa' })).doGenerate({ prompt: PROMPT })
    await generator(resolveModel('ottocloud:m', { orgId: 'org_bbb' })).doGenerate({ prompt: PROMPT })
    await generator(resolveModel('ottocloud:m', { orgId: 'org_aaa' })).doGenerate({ prompt: PROMPT })

    const orgs = seen.map((a) => decodeJwt(a!.slice('Bearer '.length)).org)
    expect(orgs).toEqual(['org_aaa', 'org_bbb', 'org_aaa'])
  })
})

describe('an install with no signing key ignores the organization entirely', () => {
  it('serves an unattributed call rather than refusing it', async () => {
    // The refusal exists to protect a deployment that bills customers. An
    // install that signs nothing has no customers to mis-bill, so the same
    // call must simply work, which is the behavior every install we do not
    // run depends on.
    process.env['MODEL_API_KEY_OTTOCLOUD'] = 'install-own-key'
    const { seen, fetchMock } = captureFetch()
    vi.stubGlobal('fetch', fetchMock)

    await generator(resolveModel('ottocloud:maker/model', NO_BILLING)).doGenerate({ prompt: PROMPT })
    expect(seen[0]).toBe('Bearer install-own-key')
  })

  it('never keys a client per organization when it cannot sign', async () => {
    // Not cosmetic. Without this, every install that will never sign would
    // still get one cached client per tenant, which is a slow leak of both
    // memory and constructions for no behavior difference at all.
    process.env['MODEL_API_KEY_OTTOCLOUD'] = 'install-own-key'
    const { seen, fetchMock } = captureFetch()
    vi.stubGlobal('fetch', fetchMock)

    await generator(resolveModel('ottocloud:m', { orgId: 'org_aaa' })).doGenerate({ prompt: PROMPT })
    await generator(resolveModel('ottocloud:m', { orgId: 'org_bbb' })).doGenerate({ prompt: PROMPT })

    // Both used the install's own credential, and neither signed anything.
    expect(seen).toEqual(['Bearer install-own-key', 'Bearer install-own-key'])
  })
})
