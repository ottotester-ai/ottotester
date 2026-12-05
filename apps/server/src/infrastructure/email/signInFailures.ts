/**
 * Why signing in to a test mailbox failed: a fixed list, so what is
 * stored, returned and logged is always one of these and never the mail
 * server's own text.
 *
 * Its own file, beside `imapClient.ts` which produces these, so the
 * mailbox model can name the list for its stored field without loading
 * the IMAP library every time the model loads.
 *
 *   - `wrong-password`: the server refused the username or password.
 *   - `unreachable`: no connection could be made, including a secure
 *     connection the server didn't accept on that port.
 *   - `timeout`: the server didn't answer in time.
 *   - `certificate`: the server's certificate couldn't be checked.
 *   - `no-secure-connection`: the server offers no secure connection, and
 *     it isn't on the install's own network.
 *   - `oauth-only`: the server offers no password sign-in.
 *   - `address-refused`: the server's address is one OttoTester never
 *     connects to.
 *   - `failed`: anything else.
 */
export const SIGN_IN_FAILURES = [
  'wrong-password',
  'unreachable',
  'timeout',
  'certificate',
  'no-secure-connection',
  'oauth-only',
  'address-refused',
  'failed',
] as const

export type SignInFailure = (typeof SIGN_IN_FAILURES)[number]
