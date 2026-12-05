/**
 * Field-level secret encryption for bearer credentials.
 *
 * Single audit point for AES-256-GCM encryption of access-granting
 * credential fields (passwords, tokens, TOTP secrets, OAuth client
 * secrets). Used by:
 *   - boot migration to upgrade existing plaintext values
 *   - `normalizeCredential` / `normalizeStep` (TestData.ts) to decrypt
 *     on read into the API response
 *   - `composeCredentialEnv` (fixtures/runtime.ts) to decrypt before
 *     injecting into the Playwright subprocess env
 *   - `normalizeCredentialsPayload` (routes/testData.ts) to encrypt on
 *     write before persisting
 *
 * Format: `enc:v1:<base64(iv||ciphertext||authTag)>`
 *   - `enc:` self-describing prefix → `isEncrypted` is a string check
 *   - `v1:` version slot → future cipher/key migrations are additive
 *   - 12-byte random IV per call (AES-GCM standard, IV reuse is
 *     catastrophic so a fresh random IV per encrypt is non-negotiable)
 *   - 16-byte auth tag verifies integrity at decrypt time
 *
 * Master key:
 *   - Read once from `process.env.MASTER_KEY` on first use
 *   - Must be base64-encoded 32 bytes (AES-256)
 *   - Validated at server boot via `assertMasterKey()` so a misconfigured
 *     deploy fails fast before any data is touched
 *
 * Threat model boundary: this protects Mongo-at-rest. The decrypt
 * function is called inside the API process — anything that can read
 * process memory can still observe plaintext.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'crypto'

const PREFIX = 'enc:v1:'
const IV_BYTES = 12          // AES-GCM standard
const AUTH_TAG_BYTES = 16    // AES-GCM standard
const KEY_BYTES = 32         // AES-256

let cachedKey: Buffer | null = null

/** Read and validate the master key from `process.env.MASTER_KEY`.
 * Cached after first successful read. Throws if the env var is missing
 * or doesn't decode to exactly 32 bytes. Call `assertMasterKey()` at
 * server boot so the failure surfaces immediately rather than at the
 * first encrypt attempt. */
function getMasterKey(): Buffer {
  if (cachedKey) return cachedKey
  const raw = process.env.MASTER_KEY
  if (!raw || !raw.trim()) {
    throw new Error(
      '[crypto] MASTER_KEY env var is missing. Generate one with `openssl rand -base64 32` and add it to .env. Refusing to encrypt or decrypt without it.',
    )
  }
  let decoded: Buffer
  try {
    decoded = Buffer.from(raw.trim(), 'base64')
  } catch {
    throw new Error('[crypto] MASTER_KEY is not valid base64. Generate one with `openssl rand -base64 32`.')
  }
  if (decoded.length !== KEY_BYTES) {
    throw new Error(
      `[crypto] MASTER_KEY decodes to ${decoded.length} bytes, expected ${KEY_BYTES}. Generate one with \`openssl rand -base64 32\`.`,
    )
  }
  cachedKey = decoded
  return decoded
}

/** Validate the master key at server boot. Throws on missing/invalid;
 * caller (server entry) catches and exits. */
export function assertMasterKey(): void {
  getMasterKey()
}

/** True if `value` already carries the `enc:v1:` envelope. Cheap
 * string check — no decryption performed. Safe to call on any string
 * (or non-string, in which case false). */
export function isEncrypted(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith(PREFIX)
}

/** Encrypt a plaintext string into the `enc:v1:...` envelope. Empty
 * or undefined input returns the input unchanged — encrypting empty
 * fields is meaningless and the caller (write path) should skip them.
 * Already-encrypted values are returned as-is so the function is
 * idempotent (re-encrypting an existing ciphertext would change its
 * value to garbage from the consumer's perspective). */
export function encryptSecret(plaintext: string | undefined | null): string | undefined {
  if (plaintext === undefined || plaintext === null || plaintext === '') return plaintext ?? undefined
  if (isEncrypted(plaintext)) return plaintext
  const key = getMasterKey()
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const authTag = cipher.getAuthTag()
  const envelope = Buffer.concat([iv, ciphertext, authTag]).toString('base64')
  return PREFIX + envelope
}

/** Decrypt an `enc:v1:...` envelope back to plaintext. Idempotent
 * passthrough on plaintext input, so call sites don't need to know
 * whether a particular field happens to be encrypted yet (useful
 * during the migration window and for fields that legitimately stay
 * plaintext like `username`). Empty/undefined returns the input.
 *
 * Throws on:
 *   - `enc:v1:` envelope that fails AES-GCM auth (key mismatch or
 *     tampered ciphertext)
 *   - `enc:v1:` envelope shorter than IV+authTag = no payload
 * The thrown error is intentionally distinct from "value is plaintext"
 * so a key-rotation accident surfaces as an error rather than silently
 * returning garbage. */
export function decryptSecret(value: string | undefined | null): string | undefined {
  if (value === undefined || value === null || value === '') return value ?? undefined
  if (!isEncrypted(value)) return value
  const envelope = Buffer.from(value.slice(PREFIX.length), 'base64')
  if (envelope.length < IV_BYTES + AUTH_TAG_BYTES) {
    throw new Error('[crypto] decrypt failed: envelope shorter than IV+authTag')
  }
  const iv = envelope.subarray(0, IV_BYTES)
  const authTag = envelope.subarray(envelope.length - AUTH_TAG_BYTES)
  const ciphertext = envelope.subarray(IV_BYTES, envelope.length - AUTH_TAG_BYTES)
  const key = getMasterKey()
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(authTag)
  try {
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    return plaintext.toString('utf8')
  } catch (err) {
    throw new Error(
      `[crypto] decrypt failed for credential field — MASTER_KEY mismatch or corrupted ciphertext (${err instanceof Error ? err.message : String(err)})`,
    )
  }
}

/** Field names that are encrypted at rest. Single source of truth —
 * referenced by the boot migration, the write path, and any test that
 * verifies the encryption surface. SystemFixture and Workspace are
 * exempt; this list only applies to credential step values. */
export const ENCRYPTED_BEARER_FIELDS = ['password', 'token', 'totpSecret', 'clientSecret'] as const

export type EncryptedBearerField = typeof ENCRYPTED_BEARER_FIELDS[number]
