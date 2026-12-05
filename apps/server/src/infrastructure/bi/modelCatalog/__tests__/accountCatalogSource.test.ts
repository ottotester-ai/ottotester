/**
 * The account's own price list as a third catalog.
 *
 * Three decisions are pinned here, each one a case where the obvious
 * behavior is wrong:
 *
 * An install with no OttoCloud account is not failing. Reporting it as a
 * skip puts a warning in the daily job on most installs, forever, about a
 * source that was never meant to run there.
 *
 * A gateway that lists no models is a fresh account, not a broken one. A
 * gateway that lists models we cannot price IS broken, even though the row
 * count is the same in both cases.
 *
 * The conversion is the aggregator's, with a different prefix. The wire
 * shapes are identical by design on the far end, so a second copy of the
 * converter would be duplication rather than a difference.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { convertAggregatorToRows } from '../aggregatorConverter.js'

const ACCOUNT = { MODEL_API_KEY_OTTOCLOUD: 'sk-secret-do-not-log' }
const ADDRESS = { MODEL_BASE_URL_OTTOCLOUD: 'http://localhost:4000/v1' }

/** One model, in the shape the gateway publishes. */
const model = (id: string, prompt = '0.000001', completion = '0.000003') => ({
  id,
  object: 'model',
  created: 1_700_000_000,
  owned_by: id.split('/')[0],
  context_length: 200_000,
  pricing: { prompt, completion },
})

let saved: Record<string, string | undefined> = {}

function setEnv(vars: Record<string, string>) {
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k]
    process.env[k] = v
  }
}

beforeEach(() => {
  saved = {}
})

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('the conversion is the aggregator own, with a different prefix', () => {
  it('prices the gateway list exactly as it prices the aggregator list', () => {
    // The wire shapes are identical, and deliberately so: the gateway
    // publishes the aggregator's shape precisely so an install reads it
    // as one more catalog with no new code. A second converter would be
    // a copy, not a difference.
    const payload = { object: 'list', data: [model('anthropic/claude-haiku-4.5')] }
    const asGateway = convertAggregatorToRows(payload as never, 'ottocloud')
    const asAggregator = convertAggregatorToRows(payload as never, 'openrouter')

    expect(asGateway.rows).toHaveLength(1)
    expect(asGateway.rows[0]!.namePattern).toBe('ottocloud:anthropic/claude-haiku-4.5')
    expect(asAggregator.rows[0]!.namePattern).toBe('openrouter:anthropic/claude-haiku-4.5')

    // Everything except the prefix is the same work.
    const strip = (r: Record<string, unknown>) => ({ ...r, namePattern: undefined })
    expect(strip(asGateway.rows[0] as never)).toEqual(strip(asAggregator.rows[0] as never))
  })

  it('keeps reading the fields the gateway does publish', () => {
    const r = convertAggregatorToRows(
      { object: 'list', data: [model('openai/gpt-5-mini')] } as never,
      'ottocloud',
    )
    expect(r.rows[0]!.maxInputTokens).toBe(200_000)
    expect(r.rows[0]!.inputCentsPer1M).toBeGreaterThan(0)
    expect(r.rows[0]!.outputCentsPer1M).toBeGreaterThan(0)
  })

  it('does not invent the optional fields the gateway omits', () => {
    // Cache rates, modalities and supported parameters are absent from
    // this list. They must stay unknown rather than become a fabricated
    // false, which is the tri-state rule the converter already follows.
    const r = convertAggregatorToRows(
      { object: 'list', data: [model('z-ai/glm-4.7-flash')] } as never,
      'ottocloud',
    )
    const row = r.rows[0]!
    expect(row.cacheReadCentsPer1M).toBeUndefined()
    expect(row.imageInput).toBeUndefined()
    expect(row.toolCallingUpstream).toBeUndefined()
  })

  it('namespaces to whatever the caller names, aggregator included', () => {
    const r = convertAggregatorToRows({ object: 'list', data: [model('a/b')] } as never, 'openrouter')
    expect(r.rows[0]!.namePattern).toBe('openrouter:a/b')
  })
})

describe('whether the source applies to this install', () => {
  it('does not apply when there is no account', async () => {
    setEnv(ADDRESS)
    saved.MODEL_API_KEY_OTTOCLOUD = process.env.MODEL_API_KEY_OTTOCLOUD
    delete process.env.MODEL_API_KEY_OTTOCLOUD
    const { accountCatalogEnabled } = await import('../accountCatalog.js')
    expect(accountCatalogEnabled(process.env.MODEL_BASE_URL_OTTOCLOUD)).toBe(false)
  })

  it('does not apply on an old account id with no key, which is the same as none', async () => {
    setEnv({ ...ADDRESS, ACCOUNT_ID: 'acct-1' })
    saved.MODEL_API_KEY_OTTOCLOUD = process.env.MODEL_API_KEY_OTTOCLOUD
    delete process.env.MODEL_API_KEY_OTTOCLOUD
    const { accountCatalogEnabled } = await import('../accountCatalog.js')
    expect(accountCatalogEnabled(process.env.MODEL_BASE_URL_OTTOCLOUD)).toBe(false)
  })

  it('does not apply when there is an account but no address to ask', async () => {
    setEnv(ACCOUNT)
    saved.MODEL_BASE_URL_OTTOCLOUD = process.env.MODEL_BASE_URL_OTTOCLOUD
    delete process.env.MODEL_BASE_URL_OTTOCLOUD
    const { accountCatalogEnabled } = await import('../accountCatalog.js')
    expect(accountCatalogEnabled(process.env.MODEL_BASE_URL_OTTOCLOUD)).toBe(false)
  })

  it('applies when the installer set both up', async () => {
    setEnv({ ...ACCOUNT, ...ADDRESS })
    const { accountCatalogEnabled } = await import('../accountCatalog.js')
    expect(accountCatalogEnabled(process.env.MODEL_BASE_URL_OTTOCLOUD)).toBe(true)
  })

  it('applies on a hosted server that has its own key', async () => {
    // Under organization scope the install key is the server's own account,
    // set on purpose. Without this the hosted catalog has no OttoCloud
    // models at all, while every customer call already routes through the
    // gateway on its own signed note.
    setEnv({ ...ACCOUNT, ...ADDRESS, ACCOUNT_SCOPE: 'organization' })
    const { accountCatalogEnabled } = await import('../accountCatalog.js')
    expect(accountCatalogEnabled(process.env.MODEL_BASE_URL_OTTOCLOUD)).toBe(true)
  })

  it('does not apply on a hosted server with no key of its own', async () => {
    setEnv({ ...ADDRESS, ACCOUNT_SCOPE: 'organization' })
    saved.MODEL_API_KEY_OTTOCLOUD = process.env.MODEL_API_KEY_OTTOCLOUD
    delete process.env.MODEL_API_KEY_OTTOCLOUD
    const { accountCatalogEnabled } = await import('../accountCatalog.js')
    expect(accountCatalogEnabled(process.env.MODEL_BASE_URL_OTTOCLOUD)).toBe(false)
  })

  it('applies again when the scope says one account for the install', async () => {
    setEnv({ ...ACCOUNT, ...ADDRESS, ACCOUNT_SCOPE: 'install' })
    const { accountCatalogEnabled } = await import('../accountCatalog.js')
    expect(accountCatalogEnabled(process.env.MODEL_BASE_URL_OTTOCLOUD)).toBe(true)
  })
})

describe('fetching the account list', () => {
  it('sends the credential and asks the right address', async () => {
    setEnv({ ...ACCOUNT, ...ADDRESS })
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ object: 'list', data: [] }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const { fetchAccountCatalog } = await import('../accountCatalog.js')
    await fetchAccountCatalog(process.env.MODEL_BASE_URL_OTTOCLOUD, () => {})

    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('http://localhost:4000/v1/models')
    expect(init.headers.Authorization).toBe('Bearer sk-secret-do-not-log')
  })

  it('never puts the credential in a failure message', async () => {
    // A warning that pastes a key into a log file has leaked it to
    // everyone who can read logs. Asserted on every failure branch,
    // because it only takes one to undo it.
    setEnv({ ...ACCOUNT, ...ADDRESS })
    const cases: (() => void)[] = [
      () => vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED'))),
      () => vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 401 }))),
      () => vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 503 }))),
      () => vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('not json', { status: 200 }))),
    ]
    const { fetchAccountCatalog } = await import('../accountCatalog.js')
    for (const arrange of cases) {
      arrange()
      const err = await fetchAccountCatalog(process.env.MODEL_BASE_URL_OTTOCLOUD, () => {}).catch((e: Error) => e)
      expect(err).toBeInstanceOf(Error)
      expect((err as Error).message).not.toContain('sk-secret-do-not-log')
      expect((err as Error).message).not.toContain('Bearer')
    }
  })

  it('emits only an errno token from a network cause, never the whole text', async () => {
    // The earlier cases pass whether or not the code lifts a token out,
    // because a real network message happens not to contain the key. This
    // one puts the key in the cause on purpose, which is the only way to
    // tell "we allowlist a short code" from "we pass the message along".
    setEnv({ ...ACCOUNT, ...ADDRESS })
    const wire = new TypeError('fetch failed')
    ;(wire as { cause?: unknown }).cause = new Error(
      'connect ECONNREFUSED while sending Bearer sk-secret-do-not-log',
    )
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(wire))

    const { fetchAccountCatalog } = await import('../accountCatalog.js')
    const err = await fetchAccountCatalog(process.env.MODEL_BASE_URL_OTTOCLOUD, () => {}).catch((e: Error) => e)

    expect((err as Error).message).toContain('ECONNREFUSED')
    expect((err as Error).message).not.toContain('sk-secret-do-not-log')
  })

  it('does not quote a body back, in case the gateway echoed the key', async () => {
    // A parse failure names the text it choked on. If a gateway ever
    // reflected the Authorization header into its error body, quoting it
    // would write the key to the log by a different route.
    setEnv({ ...ACCOUNT, ...ADDRESS })
    vi.stubGlobal(
      'fetch',
      // The key FIRST, deliberately: a parse error quotes only the first
      // few characters of the body, so a fixture with it at the end would
      // pass whether or not the body is quoted.
      vi.fn().mockResolvedValue(new Response('sk-secret-do-not-log was rejected', { status: 200 })),
    )

    const { fetchAccountCatalog } = await import('../accountCatalog.js')
    const err = await fetchAccountCatalog(process.env.MODEL_BASE_URL_OTTOCLOUD, () => {}).catch((e: Error) => e)

    expect((err as Error).message).toContain('not JSON')
    expect((err as Error).message).not.toContain('sk-secret-')
  })

  it('names a rejected key plainly, because that is the one an operator can fix', async () => {
    setEnv({ ...ACCOUNT, ...ADDRESS })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 401 })))
    const { fetchAccountCatalog } = await import('../accountCatalog.js')
    const err = await fetchAccountCatalog(process.env.MODEL_BASE_URL_OTTOCLOUD, () => {}).catch((e: Error) => e)
    expect((err as Error).message).toContain('credential was rejected')
  })

  it('does not log the credential on the way out either', async () => {
    setEnv({ ...ACCOUNT, ...ADDRESS })
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ object: 'list', data: [] }), { status: 200 })),
    )
    const lines: string[] = []
    const { fetchAccountCatalog } = await import('../accountCatalog.js')
    await fetchAccountCatalog(process.env.MODEL_BASE_URL_OTTOCLOUD, (_l, m) => void lines.push(m))
    expect(lines.join('\n')).not.toContain('sk-secret-do-not-log')
  })
})

describe('the credential survives no failure path, against real fetch', () => {
  // The mocked cases above only prove the errors I thought to construct.
  // This one uses the runtime's own fetch, because a leak found in review
  // came from inside it: Node puts the whole header value into
  // the exception when a credential cannot go in a header, and that text
  // was being copied into our error and logged.
  // A newline in the middle, which is what makes the runtime refuse it
  // and put the whole value in the exception.
  const MALFORMED = 'sk-secret-do-not-log\ninjected'

  it('a credential the runtime will not accept never reaches the message', async () => {
    setEnv({
      MODEL_API_KEY_OTTOCLOUD: MALFORMED,
      MODEL_BASE_URL_OTTOCLOUD: 'http://127.0.0.1:45999/v1',
    })
    const { fetchAccountCatalog } = await import('../accountCatalog.js')

    const err = await fetchAccountCatalog(process.env.MODEL_BASE_URL_OTTOCLOUD, () => {}).catch((e: Error) => e)

    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).not.toContain('sk-secret-do-not-log')
    expect((err as Error).message).not.toContain('injected')
    // And it still says something an operator can act on.
    expect((err as Error).message).toContain('http://127.0.0.1:45999/v1/models')
  })

  it('proves the runtime really does put it in the exception', async () => {
    // Guards the guard. If a future Node stopped leaking, this fails and
    // whoever sees it can decide the protection is no longer needed —
    // rather than the test above passing for the wrong reason forever.
    const raw = await fetch('http://127.0.0.1:45999/v1/models', {
      headers: { Authorization: `Bearer ${MALFORMED}` },
    }).catch((e: Error) => e)
    expect(raw).toBeInstanceOf(Error)
    expect((raw as Error).message).toContain('sk-secret-do-not-log')
  })

  it('a real refused connection still says which host and why', async () => {
    setEnv({
      MODEL_API_KEY_OTTOCLOUD: 'sk-well-formed',
      MODEL_BASE_URL_OTTOCLOUD: 'http://127.0.0.1:45999/v1',
    })
    const { fetchAccountCatalog } = await import('../accountCatalog.js')
    const err = await fetchAccountCatalog(process.env.MODEL_BASE_URL_OTTOCLOUD, () => {}).catch((e: Error) => e)
    expect((err as Error).message).toContain('ECONNREFUSED')
    expect((err as Error).message).not.toContain('sk-well-formed')
  })
})
