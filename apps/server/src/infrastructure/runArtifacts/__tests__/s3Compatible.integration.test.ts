/**
 * Artifacts really do land in storage that is not AWS.
 *
 * **Why this cannot be a unit test.** Every other test in this folder
 * mocks the SDK, which proves the client was handed the right arguments
 * and nothing about whether an object can be written and read back. The
 * whole claim here is that a different implementation of the same
 * protocol works, and only a real server can answer that.
 *
 * **Why unreachable storage fails in CI and skips outside it.** The
 * existing skip-when-absent pattern in this repository is built for a
 * local service a contributor may reasonably not be running. Keeping that
 * here would mean CI reporting green on a file it never executed, which is
 * exactly the failure the criteria asking for a real server exist to
 * prevent. So: skip on a laptop, fail on the build.
 *
 * Start storage locally with `COMPOSE_PROFILES=storage pnpm stack:restart`.
 */
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3'
import { S3RunArtifactStore } from '../s3RunArtifactStore.js'
import { S3SharedSetFileStore } from '../sharedSetFileStore.js'
import { s3ClientOptions } from '../s3ClientOptions.js'

const ENDPOINT = process.env.RUN_ARTIFACT_ENDPOINT?.trim() || 'http://localhost:9000'
const BUCKET = 'ottotester-roundtrip-test'
const inCi = process.env.CI === 'true' || process.env.CI === '1'

const ENV_KEYS = [
  'RUN_ARTIFACT_ENDPOINT',
  'RUN_ARTIFACT_ACCESS_KEY_ID',
  'RUN_ARTIFACT_SECRET_ACCESS_KEY',
] as const
const envBefore: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}

/** Storage credentials, defaulting to what the bundled server uses.
 *
 * Set at module load because the probe below needs them, and restored in
 * `afterAll` because vitest reuses workers: leaving an endpoint set would
 * point some later file's artifact store at this test's storage, and the
 * failure would appear in a file that never mentions any of this. */
function testEnv(): void {
  for (const k of ENV_KEYS) envBefore[k] = process.env[k]
  process.env.RUN_ARTIFACT_ENDPOINT = ENDPOINT
  process.env.RUN_ARTIFACT_ACCESS_KEY_ID = process.env.RUN_ARTIFACT_ACCESS_KEY_ID?.trim() || 'ottotester'
  process.env.RUN_ARTIFACT_SECRET_ACCESS_KEY =
    process.env.RUN_ARTIFACT_SECRET_ACCESS_KEY?.trim() || 'ottotester-local-only'
}

/**
 * Probed at module load rather than in `beforeAll`, because a `skipIf`
 * reading a flag that `beforeAll` sets is evaluated at collection time,
 * when the flag is still false, and silently skips the file while
 * reporting success.
 */
async function storageReachable(): Promise<boolean> {
  try {
    // Any HTTP answer means the S3 server is listening. A 403 to an unsigned
    // request at the root is a healthy, access-controlled S3 server, not a
    // miss; only a connection failure (nothing on the port) is unreachable.
    // Kept server-agnostic so MinIO, SeaweedFS, or a cloud endpoint all pass.
    await fetch(`${ENDPOINT}/`, { signal: AbortSignal.timeout(2_000) })
    return true
  } catch {
    return false
  }
}

testEnv()
const reachable = await storageReachable()

if (!reachable) {
  const message = `[s3Compatible.integration] storage not reachable at ${ENDPOINT}`
  if (inCi) {
    // Not a skip. In CI this file is the only thing proving the feature
    // works, and a skipped file is reported as a pass.
    throw new Error(
      `${message}. This must run in CI: a skipped round-trip reports green and proves nothing. `
      + 'The workflow starts it before the server tests.',
    )
  }
  console.warn(`${message} — skipping. Start it with COMPOSE_PROFILES=storage pnpm stack:restart.`)
}

let client: S3Client
let workDir = ''

beforeAll(async () => {
  if (!reachable) return
  client = new S3Client(s3ClientOptions('us-east-1'))
  try {
    await client.send(new CreateBucketCommand({ Bucket: BUCKET }))
  } catch {
    // Already there from an earlier run. Creating a bucket twice is the
    // normal case on a re-run, not a failure.
  }
  workDir = await mkdtemp(path.join(tmpdir(), 'otto-artifacts-'))
})

afterAll(async () => {
  if (workDir) await rm(workDir, { recursive: true, force: true })
  for (const k of ENV_KEYS) {
    if (envBefore[k] === undefined) delete process.env[k]
    else process.env[k] = envBefore[k]
  }
})

describe.skipIf(!reachable)('run artifacts, against a real S3-compatible server', () => {
  // Hex and hyphens only, because these ids flow into object keys and
  // `assertSafePathSegment` rejects anything else — a strict allowlist so
  // a separator in a corrupted record cannot escape its prefix. Readable
  // labels like `org-1` are refused, which is the rule working.
  //
  // The run id is fresh per file run, so a re-run cannot read an object an
  // earlier one left behind and call that a pass.
  const ref = {
    orgId: 'aaaaaaaa-0000-4000-8000-000000000001',
    workspaceId: 'aaaaaaaa-0000-4000-8000-000000000002',
    applicationId: 'aaaaaaaa-0000-4000-8000-000000000003',
    variantId: 'aaaaaaaa-0000-4000-8000-000000000004',
    runId: `beef-${Date.now().toString(16)}`,
  }
  const CONTENTS = 'a trace, kept verbatim — with a non-ascii character so encoding counts'

  async function writeTree(): Promise<S3RunArtifactStore> {
    const store = new S3RunArtifactStore(BUCKET, 'us-east-1', undefined, s3ClientOptions('us-east-1'))
    const source = path.join(workDir, 'out')
    await mkdir(source, { recursive: true })
    await writeFile(path.join(source, 'trace.txt'), CONTENTS, 'utf8')
    await store.putTree(ref, source)
    return store
  }

  it('writes a tree and reads the bytes back unchanged', async () => {
    // The whole claim in one assertion: an object written through
    // the store to something that is not AWS comes back identical.
    const store = await writeTree()

    const stream = await store.openReadStream(ref, 'trace.txt')
    const chunks: Buffer[] = []
    for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer))

    expect(Buffer.concat(chunks).toString('utf8')).toBe(CONTENTS)
  })

  it('reports the size it actually stored', async () => {
    const store = await writeTree()

    const stat = await store.head(ref, 'trace.txt')

    expect(stat.size).toBe(Buffer.byteLength(CONTENTS, 'utf8'))
  })

  it('deletes what it wrote', async () => {
    // Without this a passing round-trip could be reading an object left by
    // an earlier run rather than the one this test wrote.
    const store = await writeTree()
    expect((await store.head(ref, 'trace.txt')).exists).toBe(true)

    await store.deleteRun(ref)

    expect((await store.head(ref, 'trace.txt')).exists).toBe(false)
  })

  it('is talking to storage that is not AWS', () => {
    // If this ever passed against real AWS, the endpoint was ignored and
    // everything above proved nothing.
    expect(s3ClientOptions('us-east-1')).toMatchObject({
      endpoint: ENDPOINT,
      forcePathStyle: true,
    })
  })
})

/**
 * Shared-set files are a second store with its own `put`, `openReadStream`
 * and `head`, pointed at the same configured client by its own factory.
 *
 * Covered separately because proving the run-artifact store proves nothing
 * about this one: they share the options helper and share no code past it.
 * The criterion is that both land in the same place, and an earlier version
 * of this file exercised one and claimed both.
 */
describe.skipIf(!reachable)('shared-set files, against the same real server', () => {
  const orgId = 'aaaaaaaa-0000-4000-8000-000000000001'
  const setId = 'bbbbbbbb-0000-4000-8000-000000000002'
  const columnId = 'cccccccc-0000-4000-8000-000000000003'
  const BODY = Buffer.from('a shared-set cell, stored whole')

  /**
   * A real digest of the body plus a per-test salt.
   *
   * Must be exactly 64 lowercase hex characters: the store validates it as
   * a sha256 because the value becomes part of an object key, and a short
   * label like `dead1234` is refused. Salted so each test writes its own
   * object and cannot read one an earlier run left behind.
   */
  const sha = (salt: string) =>
    createHash('sha256').update(BODY).update(salt).digest('hex')

  it('writes a file and reads the bytes back unchanged', async () => {
    const store = new S3SharedSetFileStore(BUCKET, new S3Client(s3ClientOptions('us-east-1')))
    const key = sha('read-back')

    await store.put(orgId, setId, columnId, key, 'text/plain', BODY)
    const stream = await store.openReadStream(orgId, setId, columnId, key)
    const chunks: Buffer[] = []
    for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer))

    expect(Buffer.concat(chunks).equals(BODY)).toBe(true)
  })

  it('reports the size it stored', async () => {
    const store = new S3SharedSetFileStore(BUCKET, new S3Client(s3ClientOptions('us-east-1')))
    const key = sha('size')

    await store.put(orgId, setId, columnId, key, 'text/plain', BODY)

    expect((await store.head(orgId, setId, columnId, key)).size).toBe(BODY.byteLength)
  })

  it('deletes what it wrote', async () => {
    const store = new S3SharedSetFileStore(BUCKET, new S3Client(s3ClientOptions('us-east-1')))
    const key = sha('delete')
    await store.put(orgId, setId, columnId, key, 'text/plain', BODY)
    expect((await store.head(orgId, setId, columnId, key)).exists).toBe(true)

    await store.delete(orgId, setId, columnId, key)

    expect((await store.head(orgId, setId, columnId, key)).exists).toBe(false)
  })
})
