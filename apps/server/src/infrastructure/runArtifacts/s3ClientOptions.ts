/**
 * How an S3 client for run artifacts is configured.
 *
 * **What this unlocks.** Both stores built their client as
 * `new S3Client({ region })`, with no endpoint, so they could only ever
 * reach real AWS S3. Anything else speaking the same protocol — MinIO on a
 * machine with no cloud at all, which is what an on-premise install wants,
 * or Cloudflare R2, or Google Cloud Storage in its compatibility mode — was
 * unreachable for want of one setting.
 *
 * **Why one file rather than the same lines in two factories.** Run
 * artifacts and shared-set files are configured separately and are meant to
 * land in the same place. Two copies of this parsing is exactly how they
 * end up pointed at different storage, and the symptom would be files
 * quietly written somewhere nobody looks rather than an error.
 *
 * **Why the stores stop reading the environment.** They take options now.
 * A store that reads no global state can be constructed against a test
 * server without setting variables for the whole process, which is what
 * makes the round-trip test in this folder possible.
 */
import type { S3ClientConfig } from '@aws-sdk/client-s3'

function read(name: string): string {
  return (process.env[name] ?? '').trim()
}

/**
 * Refuse anything that is not a usable address.
 *
 * Named for what it checks rather than for the first check it grew: it
 * rejects an unparseable value, a scheme that is not http or https, and
 * an address carrying credentials.
 *
 * `https://key:secret@storage.example` would put a secret into a setting
 * nothing treats as sensitive: the hosted servers declare it as a plain
 * Terraform variable, not a sensitive one, and it is not redacted by
 * anything that redacts by name.
 *
 * Refused rather than stripped. Silently discarding half of what somebody
 * typed leaves them believing a credential was accepted, and the request
 * that then fails says nothing about why.
 */
function assertUsableEndpoint(endpoint: string): void {
  let parsed: URL
  try {
    parsed = new URL(endpoint)
  } catch {
    throw new Error(
      `[runArtifacts] RUN_ARTIFACT_ENDPOINT is "${endpoint}", which is not a valid address. `
      + 'It should look like https://storage.example or http://localhost:9000.',
    )
  }
  // `new URL` accepts far more than an address. `minio:9000` parses
  // happily, with `minio:` read as the scheme and `9000` as the path, and
  // would then be handed to the SDK to fail on somewhere far from the
  // setting that is wrong. Requiring http or https is what makes this a
  // check rather than a parse.
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `[runArtifacts] RUN_ARTIFACT_ENDPOINT is "${endpoint}", which is not an http or https address. `
      + 'It should look like https://storage.example or http://localhost:9000.',
    )
  }
  if (parsed.username || parsed.password) {
    throw new Error(
      '[runArtifacts] RUN_ARTIFACT_ENDPOINT carries a username or password. '
      + 'An address is only an address: put the credentials in '
      + 'RUN_ARTIFACT_ACCESS_KEY_ID and RUN_ARTIFACT_SECRET_ACCESS_KEY, which are '
      + 'stored and redacted as secrets.',
    )
  }
}

/**
 * Storage's own credentials, or nothing.
 *
 * Nothing means the client is built exactly as it was before this existed
 * and the AWS SDK's own chain answers: the environment in development, the
 * instance role in the deployed service.
 *
 * Half a pair is refused rather than falling back to that chain. Falling
 * back would authenticate to storage with whatever the chain holds, which
 * on an install that also sends mail through SES is the mail credentials.
 * The request would fail later and somewhere else, phrased as a rejection
 * by the storage service rather than as a setting with one half missing.
 */
function credentials(): S3ClientConfig['credentials'] | undefined {
  const accessKeyId = read('RUN_ARTIFACT_ACCESS_KEY_ID')
  const secretAccessKey = read('RUN_ARTIFACT_SECRET_ACCESS_KEY')

  if (!accessKeyId && !secretAccessKey) return undefined
  if (!accessKeyId || !secretAccessKey) {
    const missing = accessKeyId ? 'RUN_ARTIFACT_SECRET_ACCESS_KEY' : 'RUN_ARTIFACT_ACCESS_KEY_ID'
    throw new Error(
      `[runArtifacts] ${missing} is not set, and the other half of the pair is. `
      + 'Set both to use storage-specific credentials, or neither to fall back to the '
      + 'standard credential chain.',
    )
  }
  return { accessKeyId, secretAccessKey }
}

/**
 * The config an `S3Client` is built from: the region it was given, plus
 * whatever the endpoint and credential settings add.
 *
 * `forcePathStyle` follows the endpoint rather than being its own setting.
 * Virtual-host addressing puts the bucket in the hostname and assumes an
 * AWS-shaped domain, so essentially every other implementation needs path
 * style. Nobody sets an endpoint and then wants the other one, so a second
 * setting would be a knob with one correct position.
 */
export function s3ClientOptions(region?: string): S3ClientConfig {
  const endpoint = read('RUN_ARTIFACT_ENDPOINT')
  const creds = credentials()

  if (endpoint) assertUsableEndpoint(endpoint)

  return {
    ...(region ? { region } : {}),
    ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
    ...(creds ? { credentials: creds } : {}),
  }
}
