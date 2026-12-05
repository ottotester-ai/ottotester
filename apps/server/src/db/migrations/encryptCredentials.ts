/**
 * Encrypt-credentials boot migration.
 *
 * Idempotent. Runs at server start before routes accept traffic so any
 * plaintext bearer values in TestData docs get the `enc:v1:` envelope
 * applied. Re-runs are no-ops because the helper detects the prefix.
 *
 * Bearer fields (the ones that grant ongoing access if read once):
 * `password`, `token`, `totpSecret`, `clientSecret`. PII like
 * `username` and descriptive fields stay plaintext by design.
 *
 * Touches only `TestData.credentials[].steps[]`. SystemFixture is
 * global/admin-seeded; nothing in it is a user-supplied secret. The
 * Workspace doc has no secret fields.
 */
import { TestData } from '@server/db/models/TestData.js'
import { encryptSecret, isEncrypted, ENCRYPTED_BEARER_FIELDS } from '@server/infrastructure/crypto/secretField.js'

export interface EncryptMigrationResult {
  testDataDocsScanned: number
  testDataDocsTouched: number
  fieldsEncrypted: number
}

export async function migrateEncryptCredentials(
  log: (level: 'info' | 'warn', msg: string) => void = () => {},
): Promise<EncryptMigrationResult> {
  const docs = await TestData.find().lean()
  const result: EncryptMigrationResult = {
    testDataDocsScanned: docs.length,
    testDataDocsTouched: 0,
    fieldsEncrypted: 0,
  }

  for (const doc of docs) {
    if (!Array.isArray(doc.credentials) || doc.credentials.length === 0) continue

    let touched = false
    const newCredentials = doc.credentials.map((cred: any) => {
      // Top-level legacy fields (older shape) might still hold
      // bearer values on some older docs. Apply the same encryption
      // so a doc that hasn't been re-saved through the canonical
      // shape doesn't keep plaintext around.
      const updatedTopLevel: Record<string, unknown> = {}
      for (const f of ENCRYPTED_BEARER_FIELDS) {
        if (cred?.[f] && !isEncrypted(cred[f])) {
          updatedTopLevel[f] = encryptSecret(cred[f])
          touched = true
          result.fieldsEncrypted++
        }
      }

      const newSteps = Array.isArray(cred?.steps)
        ? cred.steps.map((step: any) => {
            const updates: Record<string, unknown> = {}
            for (const f of ENCRYPTED_BEARER_FIELDS) {
              if (step?.[f] && !isEncrypted(step[f])) {
                updates[f] = encryptSecret(step[f])
                touched = true
                result.fieldsEncrypted++
              }
            }
            return Object.keys(updates).length > 0 ? { ...step, ...updates } : step
          })
        : cred?.steps

      return Object.keys(updatedTopLevel).length > 0 || newSteps !== cred?.steps
        ? { ...cred, ...updatedTopLevel, steps: newSteps }
        : cred
    })

    if (touched) {
      await TestData.updateOne({ _id: doc._id }, { $set: { credentials: newCredentials } })
      result.testDataDocsTouched++
      log('info', `Encrypted bearer fields in TestData ${doc._id}`)
    }
  }

  return result
}
