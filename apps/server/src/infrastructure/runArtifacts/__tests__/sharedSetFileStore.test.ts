import { describe, it, expect, beforeEach } from 'vitest'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from '@aws-sdk/client-s3'
import type { S3Client } from '@aws-sdk/client-s3'

import { S3SharedSetFileStore } from '../sharedSetFileStore.js'
import { DiskSharedSetFileStore } from '../diskSharedSetFileStore.js'
import { sharedSetFileKey } from '../sharedSetFileKey.js'

const ORG = '6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f'
const SET = 'e593b467-64de-4362-9627-fde53c662a8e'
const COL = 'd2b748bc-ae1d-4a53-903c-e878e02a5e4f'
const SHA = 'a'.repeat(64)
const KEY = sharedSetFileKey(ORG, SET, COL, SHA)
const OTHER_SET = '11111111-2222-4333-8444-555555555555'
const OTHER_ORG = '99999999-8888-4777-8666-555555555555'

class FakeS3 {
  sent: unknown[] = []
  objects = new Map<string, Buffer>()

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async send(command: any): Promise<unknown> {
    this.sent.push(command)
    if (command instanceof PutObjectCommand) {
      const key = String(command.input.Key)
      this.objects.set(key, Buffer.from(command.input.Body as Buffer))
      return {}
    }
    if (command instanceof HeadObjectCommand) {
      const body = this.objects.get(String(command.input.Key))
      if (!body) {
        const e = new Error('Not Found') as Error & {
          name: string
          $metadata: { httpStatusCode: number }
        }
        e.name = 'NotFound'
        e.$metadata = { httpStatusCode: 404 }
        throw e
      }
      return { ContentLength: body.length, LastModified: new Date('2026-05-19T12:00:00Z') }
    }
    if (command instanceof GetObjectCommand) {
      const body = this.objects.get(String(command.input.Key))
      if (!body) {
        const e = new Error('NoSuchKey') as Error & { name: string }
        e.name = 'NoSuchKey'
        throw e
      }
      return { Body: Readable.from(body) }
    }
    if (command instanceof DeleteObjectCommand) {
      this.objects.delete(String(command.input.Key))
      return {}
    }
    if (command instanceof ListObjectsV2Command) {
      const prefix = String(command.input.Prefix)
      const keys = [...this.objects.keys()].filter((k) => k.startsWith(prefix))
      return { Contents: keys.map((Key) => ({ Key })), IsTruncated: false }
    }
    if (command instanceof DeleteObjectsCommand) {
      for (const { Key } of command.input.Delete?.Objects ?? []) {
        if (Key) this.objects.delete(Key)
      }
      return {}
    }
    throw new Error(`FakeS3: unexpected command ${command?.constructor?.name}`)
  }
}

describe('S3SharedSetFileStore', () => {
  let s3: FakeS3
  let store: S3SharedSetFileStore

  beforeEach(() => {
    s3 = new FakeS3()
    store = new S3SharedSetFileStore('test-bucket', s3 as unknown as S3Client)
  })

  it('put writes the bytes under the orgId-led shared-set key', async () => {
    await store.put(ORG, SET, COL, SHA, 'application/pdf', Buffer.from('PDF'))
    expect(s3.objects.has(KEY)).toBe(true)
    expect(s3.objects.get(KEY)?.toString()).toBe('PDF')
  })

  it('put propagates the Content-Type to S3', async () => {
    await store.put(ORG, SET, COL, SHA, 'image/png', Buffer.from([0x89, 0x50]))
    const putCommand = s3.sent.find((c) => c instanceof PutObjectCommand) as PutObjectCommand
    expect(putCommand.input.ContentType).toBe('image/png')
  })

  it('head returns exists:false for a missing object', async () => {
    const stat = await store.head(ORG, SET, COL, SHA)
    expect(stat.exists).toBe(false)
  })

  it('head returns exists:true with size + lastModified after put', async () => {
    await store.put(ORG, SET, COL, SHA, 'application/pdf', Buffer.from('xx'))
    const stat = await store.head(ORG, SET, COL, SHA)
    expect(stat.exists).toBe(true)
    expect(stat.size).toBe(2)
    expect(stat.lastModified).toBeInstanceOf(Date)
  })

  it('openReadStream returns the bytes that were put', async () => {
    await store.put(ORG, SET, COL, SHA, 'application/pdf', Buffer.from('hello'))
    const stream = await store.openReadStream(ORG, SET, COL, SHA)
    const chunks: Buffer[] = []
    for await (const c of stream) chunks.push(c as Buffer)
    expect(Buffer.concat(chunks).toString()).toBe('hello')
  })

  it('delete removes the object', async () => {
    await store.put(ORG, SET, COL, SHA, 'text/plain', Buffer.from('x'))
    await store.delete(ORG, SET, COL, SHA)
    expect(s3.objects.has(KEY)).toBe(false)
    const stat = await store.head(ORG, SET, COL, SHA)
    expect(stat.exists).toBe(false)
  })

  it('deleteSet removes every file of the set, not another set', async () => {
    await store.put(ORG, SET, COL, SHA, 'text/plain', Buffer.from('a'))
    await store.put(ORG, SET, COL, 'b'.repeat(64), 'text/plain', Buffer.from('b'))
    await store.put(ORG, OTHER_SET, COL, SHA, 'text/plain', Buffer.from('c'))

    await store.deleteSet(ORG, SET)

    expect([...s3.objects.keys()]).toEqual([sharedSetFileKey(ORG, OTHER_SET, COL, SHA)])
  })

  it('deleteOrg removes every file of the organization, not another organization', async () => {
    await store.put(ORG, SET, COL, SHA, 'text/plain', Buffer.from('a'))
    await store.put(OTHER_ORG, SET, COL, SHA, 'text/plain', Buffer.from('b'))

    await store.deleteOrg(ORG)

    expect([...s3.objects.keys()]).toEqual([sharedSetFileKey(OTHER_ORG, SET, COL, SHA)])
  })

  it('rejects construction with an empty bucket name (config sanity)', () => {
    expect(
      () => new S3SharedSetFileStore('', s3 as unknown as S3Client),
    ).toThrow(/non-empty bucket/)
  })
})

describe('DiskSharedSetFileStore', () => {
  let baseDir: string
  let store: DiskSharedSetFileStore

  beforeEach(async () => {
    baseDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'shared-set-files-'))
    store = new DiskSharedSetFileStore(baseDir)
  })

  it('put writes to the on-disk path matching the S3 key', async () => {
    await store.put(ORG, SET, COL, SHA, 'application/pdf', Buffer.from('PDF'))
    const expected = path.join(baseDir, ...KEY.split('/'))
    const contents = await fsp.readFile(expected)
    expect(contents.toString()).toBe('PDF')
  })

  it('head returns exists:false then exists:true after put', async () => {
    expect((await store.head(ORG, SET, COL, SHA)).exists).toBe(false)
    await store.put(ORG, SET, COL, SHA, 'application/pdf', Buffer.from('xx'))
    expect((await store.head(ORG, SET, COL, SHA)).exists).toBe(true)
  })

  it('openReadStream returns the bytes that were put', async () => {
    await store.put(ORG, SET, COL, SHA, 'text/plain', Buffer.from('hi'))
    const stream = await store.openReadStream(ORG, SET, COL, SHA)
    const chunks: Buffer[] = []
    for await (const c of stream) chunks.push(c as Buffer)
    expect(Buffer.concat(chunks).toString()).toBe('hi')
  })

  it('delete removes the on-disk file', async () => {
    await store.put(ORG, SET, COL, SHA, 'text/plain', Buffer.from('x'))
    await store.delete(ORG, SET, COL, SHA)
    expect((await store.head(ORG, SET, COL, SHA)).exists).toBe(false)
  })

  it('rejects a non-absolute baseDir', () => {
    expect(() => new DiskSharedSetFileStore('relative/path')).toThrow(/absolute/)
  })

  it('deleteSet removes the set folder and leaves other sets', async () => {
    await store.put(ORG, SET, COL, SHA, 'text/plain', Buffer.from('a'))
    await store.put(ORG, OTHER_SET, COL, SHA, 'text/plain', Buffer.from('b'))

    await store.deleteSet(ORG, SET)

    expect((await store.head(ORG, SET, COL, SHA)).exists).toBe(false)
    expect((await store.head(ORG, OTHER_SET, COL, SHA)).exists).toBe(true)
    await expect(store.deleteSet(ORG, SET)).resolves.toBeUndefined()
  })

  it('deleteOrg removes the organization folder and leaves other organizations', async () => {
    await store.put(ORG, SET, COL, SHA, 'text/plain', Buffer.from('a'))
    await store.put(OTHER_ORG, SET, COL, SHA, 'text/plain', Buffer.from('b'))

    await store.deleteOrg(ORG)

    expect((await store.head(ORG, SET, COL, SHA)).exists).toBe(false)
    expect((await store.head(OTHER_ORG, SET, COL, SHA)).exists).toBe(true)
  })
})

describe('listFiles', () => {
  async function collect(store: { listFiles(): AsyncIterable<unknown> }): Promise<unknown[]> {
    const out: unknown[] = []
    for await (const f of store.listFiles()) out.push(f)
    return out
  }

  it('S3 lists every stored file by its parts and skips stray objects', async () => {
    const s3 = new FakeS3()
    const store = new S3SharedSetFileStore('test-bucket', s3 as unknown as S3Client)
    await store.put(ORG, SET, COL, SHA, 'text/plain', Buffer.from('a'))
    s3.objects.set('sharedSets/not-a-file-key', Buffer.from('x'))

    expect(await collect(store)).toEqual([{ orgId: ORG, setId: SET, columnId: COL, sha: SHA }])
    const list = s3.sent.find((c) => c instanceof ListObjectsV2Command) as ListObjectsV2Command
    expect(list.input.Prefix).toBe('sharedSets/')
  })

  it('disk lists every stored file with its write time, and an empty store lists nothing', async () => {
    const baseDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'shared-set-list-'))
    const store = new DiskSharedSetFileStore(baseDir)
    expect(await collect(store)).toEqual([])

    await store.put(ORG, SET, COL, SHA, 'text/plain', Buffer.from('a'))
    await store.put(OTHER_ORG, OTHER_SET, COL, SHA, 'text/plain', Buffer.from('b'))
    await fsp.writeFile(path.join(baseDir, 'sharedSets', ORG, 'stray.txt'), 'x')

    const files = (await collect(store)) as Array<{ orgId: string; setId: string; lastModified?: Date }>
    expect(files.map((f) => `${f.orgId}/${f.setId}`).sort()).toEqual([`${ORG}/${SET}`, `${OTHER_ORG}/${OTHER_SET}`].sort())
    expect(files.every((f) => f.lastModified instanceof Date)).toBe(true)
    await fsp.rm(baseDir, { recursive: true, force: true })
  })
})
