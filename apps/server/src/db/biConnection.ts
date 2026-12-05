/**
 * BI Mongoose connection. Opens a separate connection
 * to the BI database (`ottotester_bi` by default), distinct from the
 * OLTP connection in `connection.ts`. Models that hold aggregate /
 * analytics data (`runMetrics`, `modelPricing`, and Slice B's
 * `runScore`) register against this connection, not against the
 * default mongoose connection.
 *
 * Why a separate connection (vs. a separate collection in the OLTP
 * database):
 *
 *   - Visible architectural seam — anyone reading code, URIs, or
 *     DBA tools sees "this is BI, not domain."
 *   - Independent connection pool. A runaway BI aggregation cannot
 *     starve the OLTP pool that handles user-facing requests.
 *   - Independent backup / TTL / read-preference policy if needed.
 *   - Migration target (a dedicated cluster, or a different store
 *     entirely behind the `MetricsRepository` interface) becomes
 *     "point `MONGODB_BI_URI` somewhere else" rather than "carve
 *     two collections out of a shared database."
 *
 * The connection is exposed as a singleton so model files can call
 * `getBiConnection().model('RunMetrics', schema)` at module-load time
 * (after `connectBiDB()` has been awaited from the boot path).
 */
import mongoose, { type Connection } from 'mongoose'

let _connection: Connection | null = null

/**
 * Connect to the BI database. Idempotent — calling again after a
 * successful connect is a no-op. Must be awaited from the server's
 * boot path BEFORE any model file imports against `getBiConnection()`
 * resolves.
 *
 * Failure to connect is treated as a hard startup error: BI rollups
 * are part of the run-end finalize contract and silently degrading
 * to "no metrics emitted" would hide the failure from operators.
 */
export async function connectBiDB(options: { syncIndexes?: boolean } = {}): Promise<Connection> {
  if (_connection) return _connection

  const uri = process.env.MONGODB_BI_URI || 'mongodb://localhost:27017/ottotester_bi'

  try {
    const conn = await mongoose.createConnection(uri).asPromise()
    _connection = conn
    console.log('Connected to MongoDB (BI)')

    // False skips it, for a command that only reads: the sync can drop an
    // index its schema does not declare, as `connectDB`'s option says.
    if (options.syncIndexes !== false) await syncBiIndexes()

    return conn
  } catch (error) {
    console.error('MongoDB (BI) connection error:', error)
    throw error
  }
}

/**
 * Bring every BI model's indexes in line with its schema. Called once from
 * `connectBiDB`; exported so an integration test can run the exact boot step
 * against a database seeded with an older index layout.
 */
export async function syncBiIndexes(): Promise<void> {
  // Sync indexes mirroring `db/connection.ts` for the OLTP side:
  // production deployments commonly disable `autoIndex` to avoid
  // background builds on startup, and without explicit `syncIndexes()`
  // the unique compound on `modelPricing.(namePattern, provider)`
  // — plus the workspaceId / completedAt indexes on `runMetrics` —
  // would never materialize. Without the unique compound, duplicate
  // pricing rows could land silently; without the trend indexes,
  // dashboard reads degrade to full-collection scans. Dynamic
  // import to keep this module free of model-side coupling
  // (the model files import from here, not the reverse).
  const { getRunMetricsModel } = await import('./biModels/RunMetrics.js')
  const { getModelPricingModel } = await import('./biModels/ModelPricing.js')
  const { getRunScoreModel } = await import('./biModels/RunScore.js')
  // CandidateScore carries the UNIQUE
  // (proposalId, candidateOrdinal, pass) index the CQI upsert relies on,
  // plus the trend indexes the CQI dashboards read. With autoIndex off in
  // production these never materialize unless synced here.
  const { getCandidateScoreModel } = await import('./biModels/CandidateScore.js')
  await getRunMetricsModel().syncIndexes()
  await getModelPricingModel().syncIndexes()
  await getRunScoreModel().syncIndexes()
  await getCandidateScoreModel().syncIndexes()
  // The per-unit coverage rows carry a unique (run, unit) key and the
  // capture records a unique run key; the recounted trend trusts both.
  const { getCoverageUnitSnapshotModel } = await import('./biModels/CoverageUnitSnapshot.js')
  const { getCoverageCaptureRecordModel } = await import('./biModels/CoverageCaptureRecord.js')
  await getCoverageUnitSnapshotModel().syncIndexes()
  await getCoverageCaptureRecordModel().syncIndexes()
  // The hint-shown log once carried a 30-day expiry index. Syncing drops
  // it on installs that still have it (Mongoose never drops an index on
  // its own), and builds the date-window indexes Agent Memory reads.
  const { getHintRetrievalModel } = await import('./biModels/HintRetrieval.js')
  await getHintRetrievalModel().syncIndexes()
}

/**
 * Return the connection handle for model registration. Throws if
 * `connectBiDB()` hasn't completed — this is a programming error,
 * not a runtime condition: model files MUST be imported only after
 * the boot path awaits the connection.
 */
export function getBiConnection(): Connection {
  if (!_connection) {
    throw new Error(
      'BI connection not initialized — call connectBiDB() before importing biModels/*',
    )
  }
  return _connection
}

/** Tear down the BI connection. Mirrors `disconnectDB()` for the OLTP
 * side; used in tests and graceful shutdown. */
export async function disconnectBiDB(): Promise<void> {
  if (!_connection) return
  await _connection.close()
  _connection = null
  console.log('Disconnected from MongoDB (BI)')
}
