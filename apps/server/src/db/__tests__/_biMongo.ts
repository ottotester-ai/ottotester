/**
 * Shared by the integration tests that need the analytics database.
 *
 * Ten files carried the same few lines to point the analytics connection at
 * their own test database and say whether it answered. Kept beside the
 * connection's own tests, with the leading underscore the other shared test
 * helpers use, so vitest never collects it as a test file.
 */

/**
 * Point the analytics connection at `uri` and connect. True when it
 * answered; false when it did not, after closing the half-open connection,
 * so the caller can skip its tests on a host with no test Mongo.
 *
 * The connection module is loaded here, at call time, so a test's own
 * `vi.mock` calls are in place before it loads.
 */
export async function probeBiMongo(uri: string): Promise<boolean> {
  const { connectBiDB, disconnectBiDB } = await import('@server/db/biConnection.js')
  process.env.MONGODB_BI_URI = uri
  try {
    await connectBiDB()
    return true
  } catch {
    try { await disconnectBiDB() } catch { /* ignore */ }
    return false
  }
}
