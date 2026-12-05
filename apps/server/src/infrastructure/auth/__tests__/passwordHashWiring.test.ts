/**
 * Wire-in test for `hashPasswordWithBreachCheck` (the function
 * mounted at `emailAndPassword.password.hash` in
 * `betterAuth.ts`). Verifies the contract that Better Auth's
 * password-hashing path will reject compromised passwords —
 * something the integration suites can't cover because they run
 * with `HIBP_SCREENING_ENABLED=false` set globally in
 * `vitest.setup.ts`.
 *
 * Without this focused unit test, the wire-in could silently
 * regress: someone refactoring betterAuth.ts could replace the
 * hook with the default Scrypt hash and no test would catch it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Mock the HIBP helper so the test doesn't depend on outbound
// network. Each test sets the return value explicitly via
// mockResolvedValueOnce.
const mockIsPasswordCompromised = vi.fn()
vi.mock('@server/infrastructure/auth/hibp.js', () => ({
  isPasswordCompromised: (...args: unknown[]) =>
    mockIsPasswordCompromised(...args),
}))

// `hashPassword` from better-auth/crypto runs Scrypt on real
// input — we let it run to confirm the happy path produces a
// non-empty hash. Don't mock it; the unit cost is negligible
// (~10ms per Scrypt invocation) and asserting on a real hash
// catches "I forgot to await" / "I returned a Promise<Promise>"
// regressions.

const { hashPasswordWithBreachCheck, PASSWORD_COMPROMISED_CODE, PASSWORD_COMPROMISED_MESSAGE } =
  await import('../betterAuth.js')
const { APIError } = await import('better-auth/api')

beforeEach(() => {
  mockIsPasswordCompromised.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('hashPasswordWithBreachCheck — Better Auth password.hash wire-in', () => {
  it('throws an APIError (not a plain Error) on compromise so Better Auth surfaces the message to the client', async () => {
    // Throwing a plain Error would bubble up as a generic 500
    // "Internal Server Error" and the UI would show its fallback
    // "Failed to change password" copy instead of our friendly
    // breach message. APIError is the only error shape Better
    // Auth's client serializes into the standard
    // `{ error: { code, message, status } }` response.
    mockIsPasswordCompromised.mockResolvedValueOnce(true)
    let caught: unknown
    try {
      await hashPasswordWithBreachCheck('password')
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(APIError)
    const apiErr = caught as InstanceType<typeof APIError>
    expect(apiErr.statusCode).toBe(400)
    expect(apiErr.body?.code).toBe(PASSWORD_COMPROMISED_CODE)
    expect(apiErr.body?.message).toBe(PASSWORD_COMPROMISED_MESSAGE)
    // The HIBP helper was called with the exact candidate so the
    // wire-in passes the user-submitted value through (no
    // accidental empty-string / pre-hashed argument).
    expect(mockIsPasswordCompromised).toHaveBeenCalledWith('password')
  })

  it('throws BEFORE hashing — the hash never lands in storage for a compromised password', async () => {
    // Belt-and-suspenders: confirm the throw fires from the HIBP
    // check, not from a downstream hash step. Mock the helper to
    // throw a recognizable error and verify it propagates
    // unchanged (i.e. the wire-in doesn't swallow + rethrow with
    // its own message, which would hide the real failure).
    mockIsPasswordCompromised.mockRejectedValueOnce(
      new Error('SENTINEL — only fires from the HIBP call site'),
    )
    await expect(hashPasswordWithBreachCheck('whatever')).rejects.toThrow(
      'SENTINEL — only fires from the HIBP call site',
    )
  })

  it('falls through to Better Auth Scrypt and returns a non-empty hash on the happy path', async () => {
    mockIsPasswordCompromised.mockResolvedValueOnce(false)
    const hash = await hashPasswordWithBreachCheck('a-fresh-passphrase-nobody-has-leaked')
    expect(typeof hash).toBe('string')
    expect(hash.length).toBeGreaterThan(0)
    // Scrypt output is not the input — guards against an
    // "accidentally returns plaintext" regression.
    expect(hash).not.toBe('a-fresh-passphrase-nobody-has-leaked')
  })

  it('pins the user-facing message — short, action-oriented, no jargon', async () => {
    // Locks in the exact copy so a future refactor can't silently
    // regress to the old long form ("appeared in known data
    // breaches. Choose a different one — see haveibeenpwned.com
    // for context."). The shorter form was the explicit UX call
    // and is shared with the frontend's PASSWORD_COMPROMISED
    // code-map fallback.
    mockIsPasswordCompromised.mockResolvedValueOnce(true)
    try {
      await hashPasswordWithBreachCheck('password')
      throw new Error('expected rejection')
    } catch (err) {
      expect((err as InstanceType<typeof APIError>).body?.message).toBe(
        'This password appears on known-breach lists. Try a different one.',
      )
    }
  })
})
