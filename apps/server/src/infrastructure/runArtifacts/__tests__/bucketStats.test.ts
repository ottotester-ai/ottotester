/**
 * bucketStats S3 listing tests.
 *
 * Guards the contract that the Global Admin → Artifacts stats walk BOTH
 * artifact prefixes (`runs/` and `sharedSets/`) rather than the bucket
 * root. The original single-prefix-less listing sent `ListObjectsV2`
 * with no `Prefix`, which the EC2 role's prefix-conditioned
 * `s3:ListBucket` grant denies — the page failed with AccessDenied in
 * dev. These tests pin the two-prefix walk and the combined-metric
 * math so the bug can't silently return.
 *
 * The store's S3 client is injected with an in-memory fake (same shape
 * as `s3RunArtifactStore.test.ts`'s `FakeS3`) and `getRunArtifactStore`
 * is mocked to hand back that store, so the test runs without AWS.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ListObjectsV2Command } from '@aws-sdk/client-s3'

import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { DiskRunArtifactStore } from '@server/infrastructure/runArtifacts/diskRunArtifactStore.js'
import { S3RunArtifactStore } from '@server/infrastructure/runArtifacts/s3RunArtifactStore.js'

const hoisted = vi.hoisted(() => ({
  getRunArtifactStore: vi.fn(),
}))

vi.mock('@server/infrastructure/runArtifacts/storeFactory.js', () => ({
  getRunArtifactStore: () => hoisted.getRunArtifactStore(),
}))

import {
  getCachedBucketStats,
  _resetBucketStatsCacheForTests,
} from '@server/infrastructure/runArtifacts/bucketStats.js'

interface FakeObject {
  Key: string
  Size: number
  LastModified: Date
}

/** In-memory S3 stand-in that serves `ListObjectsV2` filtered by
 * `Prefix`, paginating in pages of `pageSize` so the continuation-token
 * loop is actually exercised. Records every `Prefix` it was asked for
 * so the test can assert both artifact prefixes were walked. */
class FakeListS3 {
  prefixesListed: string[] = []
  constructor(
    private readonly objects: FakeObject[],
    private readonly pageSize = 50,
  ) {}

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async send(command: any): Promise<unknown> {
    if (!(command instanceof ListObjectsV2Command)) {
      throw new Error(`FakeListS3: unexpected command ${command?.constructor?.name}`)
    }
    const prefix = String(command.input.Prefix ?? '')
    if (command.input.ContinuationToken === undefined) {
      // Record the prefix once per top-of-walk request.
      this.prefixesListed.push(prefix)
    }
    const matching = this.objects.filter((o) => o.Key.startsWith(prefix))
    const start = command.input.ContinuationToken
      ? Number(command.input.ContinuationToken)
      : 0
    const page = matching.slice(start, start + this.pageSize)
    const nextStart = start + this.pageSize
    const hasMore = nextStart < matching.length
    return {
      Contents: page.map((o) => ({
        Key: o.Key,
        Size: o.Size,
        LastModified: o.LastModified,
      })),
      IsTruncated: hasMore,
      NextContinuationToken: hasMore ? String(nextStart) : undefined,
    }
  }
}

function storeWith(objects: FakeObject[], pageSize?: number): {
  store: S3RunArtifactStore
  fake: FakeListS3
} {
  const fake = new FakeListS3(objects, pageSize)
  // Constructor is (bucket, region?, client?) — inject the fake client.
  const store = new S3RunArtifactStore(
    'ottotester-test-artifacts',
    undefined,
    fake as never,
  )
  return { store, fake }
}

describe('getCachedBucketStats (S3)', () => {
  beforeEach(() => {
    _resetBucketStatsCacheForTests()
  })
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('lists both the runs/ and sharedSets/ prefixes', async () => {
    const { store, fake } = storeWith([
      { Key: 'runs/org/a.txt', Size: 1, LastModified: new Date('2026-01-01T00:00:00Z') },
      { Key: 'sharedSets/org/b.txt', Size: 2, LastModified: new Date('2026-01-02T00:00:00Z') },
    ])
    hoisted.getRunArtifactStore.mockReturnValue(store)

    await getCachedBucketStats()

    expect(fake.prefixesListed).toEqual(['runs/', 'sharedSets/'])
  })

  it('combines objects, bytes, oldest and largest across both prefixes', async () => {
    const { store } = storeWith([
      // runs/ — three objects
      { Key: 'runs/org/a.txt', Size: 100, LastModified: new Date('2026-03-10T00:00:00Z') },
      { Key: 'runs/org/b.txt', Size: 50, LastModified: new Date('2026-02-01T00:00:00Z') },
      { Key: 'runs/org/c.txt', Size: 700, LastModified: new Date('2026-04-01T00:00:00Z') },
      // sharedSets/ — two objects; one is the oldest, one the largest
      { Key: 'sharedSets/org/d.bin', Size: 900, LastModified: new Date('2026-05-01T00:00:00Z') },
      { Key: 'sharedSets/org/e.bin', Size: 10, LastModified: new Date('2026-01-15T00:00:00Z') },
    ])
    hoisted.getRunArtifactStore.mockReturnValue(store)

    const stats = await getCachedBucketStats()

    expect(stats.objects).toBe(5)
    expect(stats.totalBytes).toBe(100 + 50 + 700 + 900 + 10)
    expect(stats.oldestObjectAt).toBe(new Date('2026-01-15T00:00:00Z').toISOString())
    expect(stats.largestObjectBytes).toBe(900)
  })

  it('excludes keys outside the two artifact prefixes', async () => {
    const { store } = storeWith([
      { Key: 'runs/org/a.txt', Size: 100, LastModified: new Date('2026-03-10T00:00:00Z') },
      // A stray key under neither prefix — must not be counted, mirroring
      // the IAM grant that only permits listing runs/ and sharedSets/.
      { Key: 'misc/secret.txt', Size: 999999, LastModified: new Date('2020-01-01T00:00:00Z') },
    ])
    hoisted.getRunArtifactStore.mockReturnValue(store)

    const stats = await getCachedBucketStats()

    expect(stats.objects).toBe(1)
    expect(stats.totalBytes).toBe(100)
    expect(stats.largestObjectBytes).toBe(100)
  })

  it('paginates each prefix to exhaustion', async () => {
    const many: FakeObject[] = Array.from({ length: 125 }, (_, i) => ({
      Key: `runs/org/file-${i}.txt`,
      Size: 1,
      LastModified: new Date('2026-03-10T00:00:00Z'),
    }))
    const { store } = storeWith(many, 50) // 3 pages for runs/
    hoisted.getRunArtifactStore.mockReturnValue(store)

    const stats = await getCachedBucketStats()

    expect(stats.objects).toBe(125)
    expect(stats.totalBytes).toBe(125)
  })
})

describe('getCachedBucketStats (disk)', () => {
  let baseDir: string

  beforeEach(async () => {
    _resetBucketStatsCacheForTests()
    baseDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'stats-disk-'))
    await fsp.mkdir(path.join(baseDir, 'runs', 'keep'), { recursive: true })
    await fsp.mkdir(path.join(baseDir, 'runs', 'gone'), { recursive: true })
    await fsp.writeFile(path.join(baseDir, 'runs', 'keep', 'a.txt'), 'aaaa')
    await fsp.writeFile(path.join(baseDir, 'runs', 'gone', 'b.txt'), 'bb')
    hoisted.getRunArtifactStore.mockReturnValue(new DiskRunArtifactStore(baseDir))
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    vi.clearAllMocks()
    await fsp.rm(baseDir, { recursive: true, force: true })
  })

  /** Make one path act as if the cleanup deleted it between being
   * listed and being read, by failing that call with `code`. */
  function failFor(method: 'stat' | 'readdir', target: string, code: string): void {
    const real = fsp[method].bind(fsp) as (...args: unknown[]) => Promise<unknown>
    vi.spyOn(fsp, method).mockImplementation((async (p: unknown, ...rest: unknown[]) => {
      if (String(p) === target) {
        throw Object.assign(new Error(`${code}: ${String(p)}`), { code })
      }
      return real(p, ...rest)
    }) as never)
  }

  it('counts every file on a quiet disk', async () => {
    const stats = await getCachedBucketStats()
    expect(stats.objects).toBe(2)
    expect(stats.totalBytes).toBe(6)
    expect(stats.largestObjectBytes).toBe(4)
  })

  it('skips a file that vanished between listing and reading it', async () => {
    failFor('stat', path.join(baseDir, 'runs', 'gone', 'b.txt'), 'ENOENT')
    const stats = await getCachedBucketStats()
    expect(stats.objects).toBe(1)
    expect(stats.totalBytes).toBe(4)
  })

  it('skips a folder that vanished between listing and reading it', async () => {
    failFor('readdir', path.join(baseDir, 'runs', 'gone'), 'ENOENT')
    const stats = await getCachedBucketStats()
    expect(stats.objects).toBe(1)
    expect(stats.totalBytes).toBe(4)
  })

  it('still fails on a permission error, so a broken disk is not reported as empty', async () => {
    failFor('readdir', path.join(baseDir, 'runs', 'gone'), 'EACCES')
    await expect(getCachedBucketStats()).rejects.toThrow(/EACCES/)
  })
})
