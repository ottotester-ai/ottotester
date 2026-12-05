/**
 * lifecycleManager — the app writes the same `runs/`-only rule the
 * infrastructure config does, replaces its own old whole-bucket rule,
 * and keeps every other rule on the bucket.
 *
 * The apply runs against an S3 store whose client is a stub that serves
 * a lifecycle configuration and records what is written back.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  GetBucketLifecycleConfigurationCommand,
  PutBucketLifecycleConfigurationCommand,
  type LifecycleRule,
  type S3Client,
} from '@aws-sdk/client-s3'

import { S3RunArtifactStore } from '@server/infrastructure/runArtifacts/s3RunArtifactStore.js'

const hoisted = vi.hoisted(() => ({ store: null as unknown }))

vi.mock('@server/infrastructure/runArtifacts/storeFactory.js', () => ({
  getRunArtifactStore: () => hoisted.store,
}))

import {
  applyLifecyclePolicy,
  getLifecycleState,
  withRetentionRule,
} from '@server/infrastructure/runArtifacts/lifecycleManager.js'

const TERRAFORM_RULE: LifecycleRule = {
  ID: 'artifact-retention',
  Status: 'Enabled',
  Filter: { Prefix: 'runs/' },
  Transitions: [{ Days: 30, StorageClass: 'STANDARD_IA' }],
  Expiration: { Days: 90 },
}
const OLD_APP_RULE: LifecycleRule = {
  ID: 'ottotester-artifact-retention',
  Status: 'Enabled',
  Filter: { Prefix: '' },
  Expiration: { Days: 90 },
}
const UNRELATED_RULE: LifecycleRule = {
  ID: 'abort-incomplete-uploads',
  Status: 'Enabled',
  Filter: { Prefix: '' },
  AbortIncompleteMultipartUpload: { DaysAfterInitiation: 7 },
}

/** An S3 client stub holding one bucket's lifecycle configuration. */
class FakeLifecycleS3 {
  written: PutBucketLifecycleConfigurationCommand[] = []
  constructor(private config: { Rules?: LifecycleRule[]; TransitionDefaultMinimumObjectSize?: string } | null) {}

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async send(command: any): Promise<unknown> {
    if (command instanceof GetBucketLifecycleConfigurationCommand) {
      if (!this.config) {
        throw Object.assign(new Error('none'), { name: 'NoSuchLifecycleConfiguration' })
      }
      return this.config
    }
    if (command instanceof PutBucketLifecycleConfigurationCommand) {
      this.written.push(command)
      this.config = {
        Rules: command.input.LifecycleConfiguration?.Rules ?? [],
        ...(command.input.TransitionDefaultMinimumObjectSize
          ? { TransitionDefaultMinimumObjectSize: command.input.TransitionDefaultMinimumObjectSize }
          : {}),
      }
      return {}
    }
    throw new Error(`unexpected command ${command?.constructor?.name}`)
  }
}

function bucketWith(config: ConstructorParameters<typeof FakeLifecycleS3>[0]): FakeLifecycleS3 {
  const fake = new FakeLifecycleS3(config)
  hoisted.store = new S3RunArtifactStore('ottotester-test-artifacts', 'us-east-2', fake as unknown as S3Client)
  return fake
}

function writtenRules(fake: FakeLifecycleS3): LifecycleRule[] {
  return fake.written.at(-1)?.input.LifecycleConfiguration?.Rules ?? []
}

beforeEach(() => {
  hoisted.store = null
})

describe('withRetentionRule', () => {
  it('writes the runs/-only rule with the 30-day move to cheaper storage', () => {
    expect(withRetentionRule([], 120)).toEqual([
      {
        ID: 'artifact-retention',
        Status: 'Enabled',
        Filter: { Prefix: 'runs/' },
        Expiration: { Days: 120 },
        Transitions: [{ Days: 30, StorageClass: 'STANDARD_IA' }],
      },
    ])
  })

  it('leaves out the move when the age limit is 30 days or less', () => {
    const [rule] = withRetentionRule([], 30)
    expect(rule?.Expiration).toEqual({ Days: 30 })
    expect(rule).not.toHaveProperty('Transitions')
  })
})

describe('applyLifecyclePolicy', () => {
  it("replaces Terraform's rule with the same rule and the new day count", async () => {
    const fake = bucketWith({ Rules: [TERRAFORM_RULE] })
    await applyLifecyclePolicy(120)
    expect(writtenRules(fake)).toEqual([{ ...TERRAFORM_RULE, Expiration: { Days: 120 } }])
  })

  it.each([
    ['the old app rule alone', [OLD_APP_RULE]],
    ['the old app rule next to the current one', [OLD_APP_RULE, TERRAFORM_RULE]],
  ])('removes %s and leaves one current rule', async (_label, rules) => {
    const fake = bucketWith({ Rules: rules })
    await applyLifecyclePolicy(120)
    const written = writtenRules(fake)
    expect(written.map((r) => r.ID)).toEqual(['artifact-retention'])
    expect(written.some((r) => r.Filter?.Prefix === '')).toBe(false)
  })

  it('keeps an unrelated rule exactly as it was', async () => {
    const fake = bucketWith({ Rules: [UNRELATED_RULE, OLD_APP_RULE] })
    await applyLifecyclePolicy(90)
    const written = writtenRules(fake)
    expect(written).toContainEqual(UNRELATED_RULE)
    expect(written.map((r) => r.ID)).toEqual(['abort-incomplete-uploads', 'artifact-retention'])
  })

  it("carries over the bucket's minimum object size setting", async () => {
    const fake = bucketWith({
      Rules: [TERRAFORM_RULE],
      TransitionDefaultMinimumObjectSize: 'all_storage_classes_128K',
    })
    await applyLifecyclePolicy(90)
    expect(fake.written[0]?.input.TransitionDefaultMinimumObjectSize).toBe('all_storage_classes_128K')
  })

  it('writes the rule to a bucket with no configuration yet', async () => {
    const fake = bucketWith(null)
    await applyLifecyclePolicy(60)
    expect(writtenRules(fake).map((r) => r.ID)).toEqual(['artifact-retention'])
  })
})

describe('getLifecycleState', () => {
  it("reads Terraform's rule on today's hosted bucket", async () => {
    bucketWith({ Rules: [TERRAFORM_RULE] })
    expect(await getLifecycleState()).toEqual({ configured: true, appliedMaxAgeDays: 90, enabled: true })
  })

  it('treats a bucket with only the old app rule as having no rule, so Apply replaces it', async () => {
    bucketWith({ Rules: [OLD_APP_RULE] })
    expect(await getLifecycleState()).toEqual({ configured: false, enabled: false })
  })
})
