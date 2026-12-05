/**
 * The one way a coding-agent tool reaches OttoTester: an HTTP call to the
 * server's own API, signed in with the caller's personal access token.
 *
 * Every tool goes through the same routes as the screens and the CI API
 * (ADR 0034), so a permission, a workspace limit or a refusal is decided
 * once, by the API, and no tool can grant more than the token's owner has.
 * That is also why this package may not import from the server.
 *
 * Two rules are enforced here rather than trusted to the API, because the
 * API does not enforce them for a token (ADR 0028, point 1):
 *
 * - **No admin routes.** A superadmin's token that sends the admin-mode
 *   header passes the admin gate. So any path under `/api/admin` is refused
 *   before a request is made, wherever the tool built it from.
 * - **Only this client's own headers.** The token, and the content type when
 *   there is a body. Nothing from the agent's request is passed on, so the
 *   admin-mode header can never arrive with a call.
 *
 * Bodies go as JSON, except a file upload, which goes as a form with one
 * file field because the upload routes take nothing else.
 *
 * `getFile` reads a file's bytes, such as a run's screenshot, rather than
 * JSON. It stops reading once the file passes its size cap, so a large
 * file is never held in memory whole, and answers that it was too large.
 */

export interface ApiOk<T> {
  ok: true
  status: number
  data: T
}

export interface ApiRefused {
  ok: false
  status: number
  /** The API's own message, as the screens would show it. */
  message: string
}

export type ApiResult<T> = ApiOk<T> | ApiRefused

export type Query = Record<string, string | number | boolean | undefined>

/** A file read by `getFile`. */
export interface ApiFile {
  ok: true
  status: number
  contentType: string
  bytes: Uint8Array
}

/** The status `getFile` answers with when a file passes its size cap.
 * The client's own, not the server's. */
export const FILE_TOO_LARGE = 413

/** A text file to upload, as an upload route's file field takes it. */
export interface UploadFile {
  /** The form field the route reads, such as `file`. */
  field: string
  /** The file's name. Its extension tells the route how to read it. */
  filename: string
  content: string
  /** The file's type, such as `text/markdown`. */
  type: string
}

export interface ApiClient {
  get<T = unknown>(path: string, query?: Query): Promise<ApiResult<T>>
  post<T = unknown>(path: string, body?: unknown): Promise<ApiResult<T>>
  patch<T = unknown>(path: string, body: unknown): Promise<ApiResult<T>>
  /** For the routes that update with PUT (suites, schedules, rules). */
  put<T = unknown>(path: string, body: unknown): Promise<ApiResult<T>>
  upload<T = unknown>(path: string, file: UploadFile): Promise<ApiResult<T>>
  delete<T = unknown>(path: string, query?: Query): Promise<ApiResult<T>>
  /** A file's bytes, refused with `FILE_TOO_LARGE` once it passes
   * `maxBytes`. */
  getFile(path: string, maxBytes: number): Promise<ApiFile | ApiRefused>
}

/** How long one API call may take. A tool that starts a long job gets an
 * id back at once, so a call this slow means something is wrong. */
const CALL_TIMEOUT_MS = 30_000

/** Why a path may not be called, or null when it may. Checked on the path
 * as the server would read it, after `..` and repeated slashes are
 * resolved, so a path built from odd input can't step around it.
 *
 * Checked twice: as sent, and with every `%xx` decoded and resolved
 * again, so `/api/%61dmin` or an id holding an encoded `../admin` is
 * refused too. A path that doesn't decode cleanly is refused. The second
 * check can refuse a path the server would in fact read as harmless (an id
 * that decodes to something with `..` in it); for a guard this is the
 * right side to err on. */
export function pathProblem(path: string): string | null {
  const notApi = 'That is not an OttoTester API path.'
  // A path, never a full address: `//host/…` or `https://host/…` would send
  // the caller's token to another server.
  if (!path.startsWith('/') || path.startsWith('//') || path.startsWith('/\\')) return notApi
  const pathOnly = path.split(/[?#]/, 1)[0]
  let decoded: string
  try {
    decoded = decodeURIComponent(pathOnly)
  } catch {
    return notApi
  }
  for (const form of [pathOnly, decoded]) {
    let resolved: string
    try {
      resolved = new URL(form.replace(/[?#]/g, '_'), 'http://x').pathname.replace(/\/{2,}/g, '/').toLowerCase()
    } catch {
      return notApi
    }
    if (!resolved.startsWith('/api/')) return notApi
    if (resolved === '/api/admin' || resolved.startsWith('/api/admin/')) {
      return 'Global Admin pages are not available to coding agents.'
    }
  }
  return null
}

/** The message to show for a refusal. Routes answer `{ error }`, or
 * `{ error: <code>, message }` when the error is a code; the readable one
 * wins. */
export function refusalMessage(status: number, body: unknown): string {
  if (body && typeof body === 'object') {
    const { error, message } = body as { error?: unknown; message?: unknown }
    const looksLikeCode = typeof error === 'string' && /^[A-Z0-9_]+$/.test(error)
    if (typeof message === 'string' && message.trim() && (looksLikeCode || typeof error !== 'string')) return message
    if (typeof error === 'string' && error.trim()) return error
    if (typeof message === 'string' && message.trim()) return message
  }
  if (status === 401) return 'The personal access token was not accepted. It may have expired or been revoked.'
  if (status === 403) return 'The personal access token is not allowed to do that.'
  if (status === 404) return 'OttoTester could not find that.'
  return `OttoTester refused the request (status ${status}).`
}

function withQuery(path: string, query?: Query): string {
  if (!query) return path
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value))
  }
  const text = params.toString()
  return text ? `${path}${path.includes('?') ? '&' : '?'}${text}` : path
}

/** A client for one caller. `baseUrl` is the server's own address, as the
 * door gives it. `fetchImpl` is for tests. */
export function createApiClient(opts: {
  token: string
  baseUrl: string
  fetchImpl?: typeof fetch
}): ApiClient {
  const doFetch = opts.fetchImpl ?? fetch

  async function call<T>(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, body?: unknown, file?: UploadFile): Promise<ApiResult<T>> {
    const problem = pathProblem(path)
    if (problem) return { ok: false, status: 403, message: problem }
    const target = new URL(path, opts.baseUrl)
    if (target.origin !== new URL(opts.baseUrl).origin) {
      return { ok: false, status: 403, message: 'That is not an OttoTester API path.' }
    }
    const headers: Record<string, string> = {
      authorization: `Bearer ${opts.token}`,
      accept: 'application/json',
    }
    // A form sets its own content type, with the boundary between parts.
    let payload: string | FormData | undefined
    if (file) {
      payload = new FormData()
      payload.append(file.field, new Blob([file.content], { type: file.type }), file.filename)
    } else if (body !== undefined) {
      headers['content-type'] = 'application/json'
      payload = JSON.stringify(body)
    }
    let res: Response
    try {
      res = await doFetch(target, {
        method,
        headers,
        body: payload,
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        redirect: 'error',
      })
    } catch {
      return { ok: false, status: 503, message: 'OttoTester did not answer in time. Try again.' }
    }
    const text = await res.text()
    let parsed: unknown = undefined
    try {
      parsed = text ? JSON.parse(text) : undefined
    } catch {
      parsed = undefined
    }
    if (!res.ok) return { ok: false, status: res.status, message: refusalMessage(res.status, parsed) }
    return { ok: true, status: res.status, data: parsed as T }
  }

  /** Reads at most `maxBytes` of a response body, or null when it runs
   * over. Cancels the rest of the download rather than reading it. */
  async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array | null> {
    const declared = Number(res.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel()
      return null
    }
    if (!res.body) return new Uint8Array()
    const reader = res.body.getReader()
    const parts: Uint8Array[] = []
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) {
        await reader.cancel()
        return null
      }
      parts.push(value)
    }
    const out = new Uint8Array(size)
    let at = 0
    for (const part of parts) {
      out.set(part, at)
      at += part.byteLength
    }
    return out
  }

  async function getFile(path: string, maxBytes: number): Promise<ApiFile | ApiRefused> {
    const problem = pathProblem(path)
    if (problem) return { ok: false, status: 403, message: problem }
    const target = new URL(path, opts.baseUrl)
    if (target.origin !== new URL(opts.baseUrl).origin) {
      return { ok: false, status: 403, message: 'That is not an OttoTester API path.' }
    }
    let res: Response
    try {
      res = await doFetch(target, {
        method: 'GET',
        headers: { authorization: `Bearer ${opts.token}`, accept: '*/*' },
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        redirect: 'error',
      })
    } catch {
      return { ok: false, status: 503, message: 'OttoTester did not answer in time. Try again.' }
    }
    if (!res.ok) {
      let parsed: unknown = undefined
      try {
        parsed = JSON.parse(await res.text())
      } catch {
        parsed = undefined
      }
      return { ok: false, status: res.status, message: refusalMessage(res.status, parsed) }
    }
    const bytes = await readCapped(res, maxBytes)
    if (!bytes) return { ok: false, status: FILE_TOO_LARGE, message: 'The file is too large to send.' }
    const contentType = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
    return { ok: true, status: res.status, contentType, bytes }
  }

  return {
    getFile,
    get: (path, query) => call('GET', withQuery(path, query)),
    post: (path, body) => call('POST', path, body ?? {}),
    patch: (path, body) => call('PATCH', path, body),
    put: (path, body) => call('PUT', path, body),
    upload: (path, file) => call('POST', path, undefined, file),
    delete: (path, query) => call('DELETE', withQuery(path, query)),
  }
}
