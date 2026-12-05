/**
 * The test harness every tool test shares: a real MCP client talking to
 * the server this package builds, and a fake API answering every call the
 * tools make. The fake records each request, so a test can check what was
 * sent as well as what came back.
 *
 * Shared so the tool groups' tests agree on how a request is recorded: a
 * JSON body is parsed, and a file upload is recorded field by field with
 * each file's name, type and text.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createMcpServer } from '../index.js'

export const TOKEN = 'otto_pat_testCallerToken0001'
export const API = 'http://127.0.0.1:3001'

export interface Sent {
  method: string
  path: string
  headers: Record<string, string>
  body?: unknown
}

/** A route's answer: JSON `body`, or a file's `bytes` with its type. A
 * file says its length unless `noLength` is set, as a streamed file
 * wouldn't. */
export type Route = (sent: Sent) => {
  status?: number
  body?: unknown
  bytes?: Uint8Array
  contentType?: string
  noLength?: boolean
}

/** A form body as the fake records it: each field, and each file's name,
 * type and text. */
async function recordForm(form: FormData): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {}
  for (const [field, value] of form.entries()) {
    out[field] = typeof value === 'string' ? value : { filename: value.name, type: value.type, text: await value.text() }
  }
  return out
}

/** A fake API and the client to reach the tools with. `routes` is keyed
 * `METHOD /path`, without the query. Call `reset` before each test. */
export function fakeApi(opts: { appUrl?: string } = {}) {
  const routes: Record<string, Route> = {}
  const sent: Sent[] = []

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    const raw = init?.body
    const record: Sent = {
      method,
      path: url.pathname + url.search,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: raw instanceof FormData ? await recordForm(raw) : raw ? JSON.parse(String(raw)) : undefined,
    }
    sent.push(record)
    const route = routes[`${method} ${url.pathname}`]
    if (!route) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 })
    const { status = 200, body, bytes, contentType, noLength } = route(record)
    if (bytes) {
      const headers: Record<string, string> = { 'content-type': contentType ?? 'application/octet-stream' }
      if (!noLength) headers['content-length'] = String(bytes.byteLength)
      return new Response(bytes, { status, headers })
    }
    return new Response(body === undefined ? null : JSON.stringify(body), { status })
  }

  async function connect() {
    const server = createMcpServer({ apiUrl: API, token: TOKEN, fetchImpl, ...(opts.appUrl ? { appUrl: opts.appUrl } : {}) })
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await server.connect(serverSide)
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(clientSide)
    return client
  }

  /** Calls a tool and returns its reply: parsed JSON, or the refusal's
   * plain text. */
  async function call(name: string, args: Record<string, unknown> = {}) {
    const client = await connect()
    const result = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean
      content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>
    }
    const text = result.content.find(c => c.type === 'text')?.text ?? ''
    let data: unknown = text
    try {
      data = JSON.parse(text)
    } catch {
      // a refusal is plain text
    }
    return { isError: result.isError === true, text, data: data as any, content: result.content }
  }

  function reset() {
    for (const key of Object.keys(routes)) delete routes[key]
    sent.length = 0
  }

  return { routes, sent, connect, call, reset, fetchImpl }
}

/** The workspace, app and variant the suite, schedule and chat tests use. */
export const WORKSPACE = 'ws-1'
export const APP = 'app-1'
export const VARIANT = 'var-1'

/** Answers for a variant the tools look up before they write: the variant
 * in the workspace, and its tests, two tests and a sign-in helper. Shared
 * so every group's tests see the same variant. */
export function seedVariant(routes: Record<string, Route>): void {
  routes[`GET /api/workspaces/${WORKSPACE}/variants/${VARIANT}`] = () => ({
    body: { _id: VARIANT, applicationId: APP, name: 'Staging', baseUrl: 'https://staging.example.com' },
  })
  routes[`GET /api/workspaces/${WORKSPACE}/test-plans/${APP}/${VARIANT}/test-cases`] = () => ({
    body: [
      { _id: 't-1', name: 'Checkout pays' },
      { _id: 't-2', name: 'Checkout refunds' },
      { _id: 'f-1', name: 'Sign in', type: 'fixture' },
    ],
  })
}
