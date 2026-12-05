/**
 * debugCredentialEnv — verify what composeCredentialEnv will produce
 * for a real variant in your Mongo, without running any test or
 * Playwright session. Walks getCredentials → composeCredentialEnv and
 * prints both sides so you can see exactly what the orchestrator
 * would hand to a Playwright subprocess.
 *
 * Usage:
 *   npx tsx server/src/scripts/debugCredentialEnv.ts <variantId>
 *
 * Output:
 *   - Per credential: id, role, step count, which value fields are
 *     present in step[0] (sizes only — never values themselves)
 *   - Composed env keys with size hint per key
 *
 * If the env keys section is empty but credentials exist, the values
 * aren't where composeCredentialEnv expects — that's the bug. If
 * env keys appear correctly here but the Playwright subprocess sees
 * none, the bug is in env propagation between the orchestrator and
 * the spawned process.
 */
import { config } from 'dotenv'
config({ path: '../.env' })

if (process.env.MONGODB_HOST_URI) {
  process.env.MONGODB_URI = process.env.MONGODB_HOST_URI
}

import { connectDB, disconnectDB } from '@server/db/connection.js'
import { getCredentials } from '@server/domain/credentials/index.js'
import { composeCredentialEnv } from '@server/application/fixtures/runtime.js'

async function main() {
  const variantId = process.argv[2]
  if (!variantId) {
    console.error('usage: npx tsx server/src/scripts/debugCredentialEnv.ts <variantId>')
    process.exit(1)
  }

  await connectDB()
  try {
    const creds = await getCredentials(variantId)
    console.log(`\n=== Credentials for variant ${variantId} ===`)
    console.log(`Found ${creds.length} credential(s) after normalizeCredential\n`)

    if (creds.length === 0) {
      console.log('No credentials. Check that the variantId is correct and that credentials are saved on this variant.')
    }

    for (const c of creds) {
      console.log(`Credential id=${c.id}`)
      console.log(`  roles=${c.roles.join(', ') || '(no role)'}`)
      console.log(`  label=${c.label || '(no label)'}`)
      console.log(`  steps: ${c.steps.length}`)
      for (let i = 0; i < c.steps.length; i++) {
        const s = c.steps[i]
        const sz = (v: string | undefined) => v ? `(${v.length} chars)` : 'EMPTY'
        console.log(`    step[${i}]: name=${s.name} method=${s.method}`)
        console.log(`      username:   ${sz(s.username)}`)
        console.log(`      password:   ${sz(s.password)}`)
        console.log(`      totpSecret: ${sz(s.totpSecret)}`)
        console.log(`      token:      ${sz(s.token)}`)
      }
      console.log('')
    }

    const env = composeCredentialEnv(creds)
    const keys = Object.keys(env).sort()
    console.log(`=== Composed env (${keys.length} key(s)) ===`)
    if (keys.length === 0) {
      console.log('NONE — composeCredentialEnv produced no env vars.')
      console.log('Either no credential has a role + value, or the value fields are empty.')
      console.log('See the per-credential breakdown above to find which.')
    }
    for (const k of keys) {
      console.log(`  ${k}: (${env[k].length} chars)`)
    }
    console.log('')
    console.log('These keys would be set as env vars on the Playwright subprocess.')
    console.log('Fixture specs read process.env.<KEY> to fill credential values.')
  } finally {
    await disconnectDB()
  }
}

main().catch((err) => {
  console.error('Error:', err)
  process.exit(1)
})
