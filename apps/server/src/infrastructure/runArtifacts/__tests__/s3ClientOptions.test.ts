/**
 * How storage is configured, and what it refuses.
 *
 * **The two refusals are the point.** Both exist because the alternative
 * is a failure that arrives somewhere unrelated to the setting that is
 * wrong: half a credential pair authenticates to storage with whatever the
 * shared chain holds, and an address carrying a password puts a secret
 * into a variable that nothing treats as one. In both cases the request
 * fails later, phrased as a rejection by the storage service, and the
 * person reading it has no reason to look at their own configuration.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { s3ClientOptions } from '../s3ClientOptions.js'

const KEYS = [
  'RUN_ARTIFACT_ENDPOINT',
  'RUN_ARTIFACT_ACCESS_KEY_ID',
  'RUN_ARTIFACT_SECRET_ACCESS_KEY',
] as const
const before: Partial<Record<(typeof KEYS)[number], string | undefined>> = {}

beforeEach(() => {
  for (const k of KEYS) {
    before[k] = process.env[k]
    delete process.env[k]
  }
})

afterEach(() => {
  for (const k of KEYS) {
    if (before[k] === undefined) delete process.env[k]
    else process.env[k] = before[k]
  }
})

describe('with nothing set', () => {
  it('builds what the client was built with before this existed', () => {
    // The property the deployed service depends on: no endpoint, no
    // credentials, and the SDK's own chain answers.
    expect(s3ClientOptions('us-east-1')).toEqual({ region: 'us-east-1' })
  })

  it('omits the region rather than passing undefined', () => {
    // `new S3Client({})` resolves the region from the chain; passing an
    // explicit undefined is not the same thing.
    expect(s3ClientOptions(undefined)).toEqual({})
  })
})

describe('with an endpoint', () => {
  it('switches on path-style addressing with it', () => {
    // Virtual-host addressing puts the bucket in the hostname and assumes
    // an AWS-shaped domain, so every other implementation needs this.
    process.env.RUN_ARTIFACT_ENDPOINT = 'http://minio:9000'

    expect(s3ClientOptions('us-east-1')).toEqual({
      region: 'us-east-1',
      endpoint: 'http://minio:9000',
      forcePathStyle: true,
    })
  })

  it('refuses one carrying a password, and says where credentials go', () => {
    process.env.RUN_ARTIFACT_ENDPOINT = 'https://key:secret@storage.example'

    expect(() => s3ClientOptions()).toThrow(/RUN_ARTIFACT_ACCESS_KEY_ID/)
  })

  it('refuses one carrying only a username', () => {
    process.env.RUN_ARTIFACT_ENDPOINT = 'https://key@storage.example'

    expect(() => s3ClientOptions()).toThrow(/username or password/)
  })

  it('does not strip the credentials and carry on', () => {
    // Silently discarding half of what somebody typed leaves them
    // believing it was accepted.
    process.env.RUN_ARTIFACT_ENDPOINT = 'https://key:secret@storage.example'

    expect(() => s3ClientOptions()).toThrow()
  })

  it('refuses a bare host and port, which URL parsing accepts', () => {
    // `new URL('minio:9000')` succeeds, reading `minio:` as the scheme.
    // Parsing is not validation, and without a protocol check this would
    // reach the SDK and fail far from the setting that is wrong.
    process.env.RUN_ARTIFACT_ENDPOINT = 'minio:9000'

    expect(() => s3ClientOptions()).toThrow(/not an http or https address/)
  })

  it('refuses something that does not parse at all', () => {
    process.env.RUN_ARTIFACT_ENDPOINT = 'not a url'

    expect(() => s3ClientOptions()).toThrow(/not a valid address/)
  })
})

describe('with credentials', () => {
  it('uses storage its own pair when both are set', () => {
    process.env.RUN_ARTIFACT_ACCESS_KEY_ID = 'storage-key'
    process.env.RUN_ARTIFACT_SECRET_ACCESS_KEY = 'storage-secret'

    expect(s3ClientOptions()).toEqual({
      credentials: { accessKeyId: 'storage-key', secretAccessKey: 'storage-secret' },
    })
  })

  it('refuses the id without the secret, naming what is missing', () => {
    // Falling back to the chain here would authenticate to storage with
    // the mail credentials, on any install that sends through SES.
    process.env.RUN_ARTIFACT_ACCESS_KEY_ID = 'storage-key'

    expect(() => s3ClientOptions()).toThrow(/RUN_ARTIFACT_SECRET_ACCESS_KEY/)
  })

  it('refuses the secret without the id', () => {
    process.env.RUN_ARTIFACT_SECRET_ACCESS_KEY = 'storage-secret'

    expect(() => s3ClientOptions()).toThrow(/RUN_ARTIFACT_ACCESS_KEY_ID/)
  })

  it('treats whitespace as absent, so a blank line is not half a pair', () => {
    process.env.RUN_ARTIFACT_ACCESS_KEY_ID = '   '
    process.env.RUN_ARTIFACT_SECRET_ACCESS_KEY = '  '

    expect(s3ClientOptions()).toEqual({})
  })
})

describe('the mail credentials are left alone', () => {
  it('never reads the shared chain variables', () => {
    // The collision this pair exists to avoid: an install keeping files in
    // MinIO while sending mail through SES needs two pairs, and setting
    // storage's must not disturb the ones SES authenticates with.
    process.env.AWS_ACCESS_KEY_ID = 'mail-key'
    process.env.AWS_SECRET_ACCESS_KEY = 'mail-secret'
    process.env.RUN_ARTIFACT_ACCESS_KEY_ID = 'storage-key'
    process.env.RUN_ARTIFACT_SECRET_ACCESS_KEY = 'storage-secret'

    try {
      const options = s3ClientOptions()
      expect(JSON.stringify(options)).not.toContain('mail-key')
      expect(JSON.stringify(options)).not.toContain('mail-secret')
    } finally {
      delete process.env.AWS_ACCESS_KEY_ID
      delete process.env.AWS_SECRET_ACCESS_KEY
    }
  })
})
