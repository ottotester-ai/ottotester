/**
 * The release version commands the update helper runs inside the app
 * container, where the database is.
 *
 *   node dist/scripts/version.js info
 *     Prints this image's release and the oldest release that can still
 *     read the database after this one's startup updates, as one line of
 *     JSON. Needs no database. The helper reads it before an update to
 *     decide whether a failed update can be rolled back.
 *
 *   node dist/scripts/version.js commit
 *     Confirms the running release once the helper has reached the app.
 *     Exit code 0 when it is confirmed (now or already), 1 when it is not
 *     the pending release, 2 on bad usage.
 *
 * Bundled into the image as an admin script (see scripts/build.mjs). The
 * rules live in db/versionGuard.ts; this only reports them.
 */
import { config } from 'dotenv'
import { fileURLToPath } from 'node:url'
import { dirname, resolve as resolvePath } from 'node:path'

// The repo-root .env for a checkout; inside the container the settings
// already come from the environment, and this finds nothing.
config({
  path: resolvePath(dirname(fileURLToPath(import.meta.url)), '../../../../.env'),
  quiet: true,
})

import { connectDB, disconnectDB } from '@server/db/connection.js'
import { commitRunningVersion, runningRelease } from '@server/db/versionGuard.js'
import { OLDEST_COMPATIBLE_VERSION } from '@server/db/migrations/oldestCompatibleVersion.js'

async function main(): Promise<number> {
  const command = process.argv[2]
  if (process.argv.length !== 3 || (command !== 'info' && command !== 'commit')) {
    console.error('Usage: node dist/scripts/version.js info|commit')
    return 2
  }

  if (command === 'info') {
    console.log(JSON.stringify({ release: runningRelease(), oldestCompatible: OLDEST_COMPATIBLE_VERSION }))
    return 0
  }

  // Reads and writes one record, so it skips the index sync.
  await connectDB({ syncIndexes: false })
  try {
    const outcome = await commitRunningVersion()
    const running = runningRelease() ?? 'this build'
    switch (outcome) {
      case 'committed':
        console.log(`Confirmed ${running}.`)
        return 0
      case 'already-committed':
        console.log(`${running} was already confirmed.`)
        return 0
      case 'not-a-release':
        console.log('This build is not a release, so there is nothing to confirm.')
        return 0
      case 'not-pending':
        console.error(`${running} is not waiting to be confirmed. Restart it, then try again.`)
        return 1
    }
  } finally {
    await disconnectDB()
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  },
)
